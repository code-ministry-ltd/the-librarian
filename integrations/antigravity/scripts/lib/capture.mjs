// Antigravity v2 capture orchestrator (fail-soft, fail-closed on privacy, testable).

import fs from "node:fs";
import path from "node:path";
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
import {
  completeLineBytes,
  extractAntigravityEvents,
  parseCompleteEntries,
} from "./transcript.mjs";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SHIP_BYTES = 256 * 1024;
const MAX_EMPTY_WINDOWS = 16;

/** Cursor folder: the one the Antigravity plugin host provides, else 2.x's own state folder. */
export function resolveDataDir(env) {
  const explicit = env?.PLUGIN_DATA;
  if (explicit && explicit.trim()) return explicit;
  return defaultStateDir(env, "antigravity");
}

export function resolveTranscriptPath(transcriptPath) {
  if (path.basename(transcriptPath) !== "transcript.jsonl") return transcriptPath;
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  try {
    if (fs.statSync(fullPath).isFile()) return fullPath;
  } catch {
    // Fall back to transcript.jsonl (parser fails closed on truncated_fields).
  }
  return transcriptPath;
}

function isSessionEnd(hook) {
  const name = hook && (hook.hookEventName || hook.hook_event_name);
  return name === "SessionEnd";
}

function isSubagentHook(hook) {
  return Boolean(
    hook &&
    (hook.agentId || hook.agent_id || hook.parentConversationId || hook.parent_conversation_id),
  );
}

export async function runCapture(hook, env, deps = {}) {
  const post = deps.post ?? postDelta;
  const dataDir = resolveDataDir(env);
  const h = hook && typeof hook === "object" ? hook : {};
  const conversationId = h.conversationId || h.conversation_id;

  const settings = deps.settings ?? loadSettings(env);
  if (!settings.autoSave) {
    return { posted: false, skipped: "disabled" };
  }
  if (isSubagentHook(h)) {
    return { posted: false, skipped: "subagent" };
  }

  pruneOldCursors(dataDir, PRUNE_MAX_AGE_MS, conversationId);

  try {
    if (!conversationId) {
      logSidecar(dataDir, conversationId, "skip: no conversationId");
      return { posted: false, skipped: "no-session" };
    }

    if (isProjectIgnored(h.cwd, env)) {
      return { posted: false, skipped: "ignored-project" };
    }

    const url = deriveServerUrl(settings.mcpUrl, "/transcript");
    const token = settings.token;
    if (!url || !token) {
      logSidecar(dataDir, conversationId, "skip: no Librarian server configured in client.json");
      return { posted: false, skipped: "not-configured" };
    }

    const rawTranscriptPath = h.transcriptPath || h.transcript_path;
    if (!rawTranscriptPath) {
      logSidecar(dataDir, conversationId, "skip: no transcriptPath");
      return { posted: false, skipped: "no-transcript" };
    }
    const transcriptPath = resolveTranscriptPath(rawTranscriptPath);

    let size;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      logSidecar(dataDir, conversationId, "skip: transcriptPath unreadable");
      return { posted: false, skipped: "no-transcript" };
    }

    const serverPolicy = readServerPolicy(dataDir);
    const allowPrivateMode = resolveAllowPrivateMode(settings, serverPolicy.allowPrivateMode);
    const project = deriveProject(h.cwd);
    const machine = settings.machine;

    // Reset ALL per-file state on transcript rotation/shrink.
    let cursor = readCursor(dataDir, conversationId);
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
          logSidecar(dataDir, conversationId, "skip: transcript read failed");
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
        // Fail closed: never skip past an oversized line that could hide a private toggle.
        logSidecar(
          dataDir,
          conversationId,
          `skip: oversized line exceeds ${MAX_SHIP_BYTES} bytes; cursor held (fail-closed)`,
        );
        return { posted: false, skipped: "oversized-line" };
      }

      const chunk = buf.subarray(0, consumed).toString("utf8");
      const nextOffset = start + consumed;
      const drainedToEof = nextOffset >= size;
      const ended = isSessionEnd(h) && drainedToEof;

      const { entries, invalidLines } = parseCompleteEntries(chunk);
      if (invalidLines > 0) {
        logSidecar(dataDir, conversationId, "skip: invalid JSONL lines; cursor held (fail-closed)");
        return { posted: false, skipped: "corrupt-jsonl" };
      }

      const extracted = extractAntigravityEvents(entries, {
        conversationId,
        pendingCalls: cursor.pendingCalls,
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
        convId: conversationId,
        harness: "antigravity",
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
          pendingCalls: endPrivate ? {} : extracted.pendingCalls,
        };
        writeCursor(dataDir, conversationId, cursor);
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
            conversationId,
            `ship failed (will retry): ${(err && err.message) || "network error"}`,
          );
          return { posted: false, skipped: "post-failed" };
        }
        if (!ack || !ack.ok) {
          logSidecar(dataDir, conversationId, `ship not acked (status ${ack ? ack.status : "?"})`);
          return { posted: false, skipped: "not-acked", ack };
        }
        lastAck = ack;
      }

      cursor = {
        offset: nextOffset,
        seq: publicPayload ? nextSeq : cursor.seq,
        turnSeq: endTurnSeq,
        private: endPrivate,
        pendingCalls: endPrivate ? {} : extracted.pendingCalls,
      };
      writeCursor(dataDir, conversationId, cursor);
      return { posted: true, ack: lastAck };
    }

    return { posted: false, skipped: "no-new-turns" };
  } catch (err) {
    logSidecar(
      dataDir,
      conversationId,
      `unexpected error (fail-soft): ${(err && err.message) || "unknown"}`,
    );
    return { posted: false, skipped: "error" };
  }
}

export { cursorPath };
