// Claude Code v2 capture orchestrator (fail-soft, fail-closed on privacy, testable).

import fs from "node:fs";
import {
  buildV2Deltas,
  createPrivateTracker,
  defaultStateDir,
  deriveProject,
  deriveServerUrl,
  isProjectIgnored,
  loadSettings,
  logSidecar,
  postDelta,
  pruneOldCursors,
  readServerPolicy,
  resolveAllowPrivateMode,
} from "./capture-helpers.mjs";
import { cursorPath, freshCursor, readCursor, writeCursor } from "./cursor.mjs";
import { completeLineBytes, extractClaudeEvents, parseCompleteEntries } from "./transcript.mjs";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SHIP_BYTES = 256 * 1024;
const MAX_EMPTY_WINDOWS = 16;

/** Cursor folder: the one the Claude Code plugin host provides, else 2.x's own state folder. */
export function resolveDataDir(env) {
  const explicit = env?.CLAUDE_PLUGIN_DATA;
  if (explicit && explicit.trim()) return explicit;
  return defaultStateDir(env, "claude");
}

function isSessionEnd(hook) {
  const name = hook?.hook_event_name || hook?.hookEventName;
  return name === "SessionEnd";
}

export async function runCapture(hook, env, deps = {}) {
  const post = deps.post ?? postDelta;
  const dataDir = resolveDataDir(env);
  const h = hook && typeof hook === "object" ? hook : {};
  const sessionId = h.session_id;

  const settings = deps.settings ?? loadSettings(env);
  if (!settings.autoSave) {
    return { posted: false, skipped: "disabled" };
  }
  if (h.agent_id) {
    return { posted: false, skipped: "subagent" };
  }

  pruneOldCursors(dataDir, PRUNE_MAX_AGE_MS, sessionId);

  try {
    if (!sessionId) {
      logSidecar(dataDir, sessionId, "skip: no session_id on hook input");
      return { posted: false, skipped: "no-session" };
    }

    if (isProjectIgnored(h.cwd, env)) {
      return { posted: false, skipped: "ignored-project" };
    }

    const url = deriveServerUrl(settings.mcpUrl, "/transcript");
    const token = settings.token;
    if (!url || !token) {
      logSidecar(dataDir, sessionId, "skip: no Librarian server configured in client.json");
      return { posted: false, skipped: "not-configured" };
    }

    const transcriptPath = h.transcript_path;
    if (!transcriptPath) {
      logSidecar(dataDir, sessionId, "skip: no transcript_path on hook input");
      return { posted: false, skipped: "no-transcript" };
    }

    let size;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      logSidecar(dataDir, sessionId, "skip: transcript_path unreadable");
      return { posted: false, skipped: "no-transcript" };
    }

    const serverPolicy = readServerPolicy(dataDir);
    const allowPrivateMode = resolveAllowPrivateMode(settings, serverPolicy.allowPrivateMode);
    const project = deriveProject(h.cwd);
    const machine = settings.machine;

    // Reset ALL per-file state on transcript rotation/shrink.
    let cursor = readCursor(dataDir, sessionId);
    if (cursor.offset > size) {
      cursor = freshCursor();
    }

    for (let windowIdx = 0; windowIdx < MAX_EMPTY_WINDOWS; windowIdx++) {
      const start = cursor.offset;
      const readLen = Math.min(size - start, MAX_SHIP_BYTES);
      let buf = Buffer.alloc(0);
      if (readLen > 0) {
        let fd;
        try {
          fd = fs.openSync(transcriptPath, "r");
          buf = Buffer.alloc(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, start);
          if (bytesRead < readLen) buf = buf.subarray(0, bytesRead);
        } catch {
          logSidecar(dataDir, sessionId, "skip: transcript read failed");
          return { posted: false, skipped: "no-transcript" };
        } finally {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {
              // ignore
            }
          }
        }
      }

      const consumed = completeLineBytes(buf);
      const windowIsFull = readLen === MAX_SHIP_BYTES && buf.length === MAX_SHIP_BYTES;
      if (consumed === 0 && windowIsFull) {
        // Fail closed: never skip past an oversized line that could contain `[librarian:private=on]`.
        logSidecar(
          dataDir,
          sessionId,
          `skip: single line exceeds ${MAX_SHIP_BYTES} bytes; cursor held (fail-closed)`,
        );
        return { posted: false, skipped: "oversized-line" };
      }

      const chunk = buf.subarray(0, consumed).toString("utf8");
      const nextOffset = start + consumed;
      const drainedToEof = nextOffset >= size;
      const ended = isSessionEnd(h) && drainedToEof;

      const { entries, invalidLines } = parseCompleteEntries(chunk);
      if (invalidLines > 0) {
        // Fail closed: never advance past corrupt JSONL that could hide a private-mode toggle.
        logSidecar(dataDir, sessionId, "skip: invalid JSONL lines; cursor held (fail-closed)");
        return { posted: false, skipped: "corrupt-jsonl" };
      }

      const extracted = extractClaudeEvents(entries, {
        sessionId,
        pendingTools: cursor.pendingTools,
        seenUsageIds: cursor.seenUsageIds,
      });

      const tracker = createPrivateTracker({
        startPrivate: cursor.private,
        startTurnSeq: cursor.turnSeq,
        allowPrivateMode,
      });
      for (const ev of extracted.events) {
        if (ev.kind === "turn") tracker.observeTurn(ev.turn);
        else if (ev.kind === "usage") tracker.observeUsage(ev.usage);
      }
      const { publicTurns, publicUsage, privateUsage, endPrivate, endTurnSeq } = tracker.result();

      const nextSeq = cursor.seq + 1;
      const { publicPayload, privateUsagePayload } = buildV2Deltas({
        convId: sessionId,
        harness: "claude",
        seq: nextSeq,
        project,
        machine,
        ended: ended && !endPrivate,
        hasPriorPublic: cursor.seq > 0,
        publicTurns,
        publicUsage,
        privateUsage,
      });

      if (!publicPayload && !privateUsagePayload) {
        cursor = {
          offset: nextOffset,
          seq: cursor.seq,
          turnSeq: endTurnSeq,
          private: endPrivate,
          pendingTools: endPrivate ? {} : extracted.pendingTools,
          seenUsageIds: extracted.seenUsageIds,
        };
        writeCursor(dataDir, sessionId, cursor);
        if (drainedToEof || consumed === 0) {
          return { posted: false, skipped: "no-new-turns" };
        }
        continue;
      }

      let lastAck;
      for (const payload of [publicPayload, privateUsagePayload]) {
        if (!payload) continue;
        let ack;
        try {
          ack = await post(url, payload, token);
        } catch (err) {
          logSidecar(
            dataDir,
            sessionId,
            `ship failed (will retry): ${(err && err.message) || "network error"}`,
          );
          return { posted: false, skipped: "post-failed" };
        }
        if (!ack || !ack.ok) {
          logSidecar(
            dataDir,
            sessionId,
            `ship not acked (status ${ack ? ack.status : "?"}); cursor held`,
          );
          return { posted: false, skipped: "not-acked", ack };
        }
        lastAck = ack;
      }

      cursor = {
        offset: nextOffset,
        seq: publicPayload ? nextSeq : cursor.seq,
        turnSeq: endTurnSeq,
        private: endPrivate,
        pendingTools: endPrivate ? {} : extracted.pendingTools,
        seenUsageIds: extracted.seenUsageIds,
      };
      writeCursor(dataDir, sessionId, cursor);
      return { posted: true, ack: lastAck };
    }

    return { posted: false, skipped: "no-new-turns" };
  } catch (err) {
    logSidecar(
      dataDir,
      sessionId,
      `unexpected error (fail-soft): ${(err && err.message) || "unknown"}`,
    );
    return { posted: false, skipped: "error" };
  }
}

export { cursorPath };
