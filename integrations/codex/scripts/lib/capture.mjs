// Codex v2 capture orchestrator (fail-soft, fail-closed on privacy, testable).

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
  readRecords,
  resolveAllowPrivateMode,
} from "./capture-helpers.mjs";
import { cursorPath, freshCursor, readCursor, writeCursor } from "./cursor.mjs";
import { codexSessionId, deriveConvId, decodeCodexRecord } from "./transcript.mjs";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Cursor folder: the one the Codex plugin host provides, else 2.x's own state folder. */
export function resolveDataDir(env) {
  const explicit = env?.CODEX_PLUGIN_DATA;
  if (explicit && explicit.trim()) return explicit;
  return defaultStateDir(env, "codex");
}

function isSessionEnd(hook) {
  const name = hook?.hook_event_name || hook?.hookEventName;
  return name === "SessionEnd";
}

export async function runCapture(hook, env, deps = {}) {
  const post = deps.post ?? postDelta;
  const dataDir = resolveDataDir(env);
  const h = hook && typeof hook === "object" ? hook : {};

  const settings = deps.settings ?? loadSettings(env);
  if (!settings.autoSave) {
    return { posted: false, skipped: "disabled" };
  }
  if (h.agent_id) {
    return { posted: false, skipped: "subagent" };
  }

  const convId = deriveConvId(h);
  pruneOldCursors(dataDir, PRUNE_MAX_AGE_MS, convId);

  try {
    if (!convId) {
      logSidecar(dataDir, convId, "skip: no session_id or transcript_path");
      return { posted: false, skipped: "no-session" };
    }

    if (isProjectIgnored(h.cwd, env)) {
      return { posted: false, skipped: "ignored-project" };
    }

    const url = deriveServerUrl(settings.mcpUrl, "/transcript");
    const token = settings.token;
    if (!url || !token) {
      logSidecar(dataDir, convId, "skip: no Librarian server configured in client.json");
      return { posted: false, skipped: "not-configured" };
    }

    const transcriptPath = h.transcript_path;
    if (!transcriptPath) {
      logSidecar(dataDir, convId, "skip: no transcript_path");
      return { posted: false, skipped: "no-transcript" };
    }

    let size;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      logSidecar(dataDir, convId, "skip: transcript_path unreadable");
      return { posted: false, skipped: "no-transcript" };
    }

    const serverPolicy = readServerPolicy(dataDir);
    const allowPrivateMode = resolveAllowPrivateMode(settings, serverPolicy.allowPrivateMode);
    const project = deriveProject(h.cwd);
    const machine = settings.machine;

    // Reset ALL per-file state on transcript rotation/shrink.
    let cursor = readCursor(dataDir, convId);
    if (cursor.offset > size) {
      cursor = freshCursor();
    }

    const extracted = { ...cursor };
    let nextOffset = cursor.offset;
    const sessionId = codexSessionId(convId, machine);
    // Beta.1 could advance over an unrecognised UserMessage. Replay the prefix
    // locally to recover control state without resending acknowledged content.
    if (cursor.legacy) {
      const prefix = createPrivateTracker({ allowPrivateMode });
      const state = freshCursor();
      let boundary = 0;
      for (const { entry, end } of readRecords(transcriptPath)) {
        if (end > cursor.offset) break;
        if (!entry || typeof entry.type !== "string") throw new Error("invalid prefix");
        for (const ev of decodeCodexRecord(entry, end, sessionId, state)) {
          if (ev.kind === "turn") prefix.observeTurn(ev.turn);
        }
        boundary = end;
        if (end === cursor.offset) break;
      }
      if (boundary !== cursor.offset) throw new Error("invalid cursor");
      cursor.private = cursor.private || prefix.isPrivate();
      Object.assign(extracted, {
        pendingCalls: cursor.private ? {} : state.pendingCalls,
        mirror: state.mirror,
        lastModel: state.lastModel,
        lastTotalUsage: state.lastTotalUsage,
      });
    }
    const tracker = createPrivateTracker({
      startPrivate: cursor.private,
      startTurnSeq: cursor.turnSeq,
      allowPrivateMode,
    });
    for (const { entry, end } of readRecords(transcriptPath, cursor.offset)) {
      if (end > size) break;
      if (!entry || typeof entry.type !== "string") throw new Error("invalid entry");
      nextOffset = end;
      for (const ev of decodeCodexRecord(entry, end, sessionId, extracted)) {
        if (ev.kind === "turn") tracker.observeTurn(ev.turn);
        else if (ev.kind === "usage") tracker.observeUsage(ev.usage);
      }
    }
    const ended = isSessionEnd(h) && nextOffset === size;
    const { publicTurns, publicUsage, privateUsage, endPrivate, endTurnSeq } = tracker.result();

    const nextSeq = cursor.seq + 1;
    const { publicPayload, privateUsagePayload } = buildV2Deltas({
      convId: sessionId,
      harness: "codex",
      seq: nextSeq,
      project,
      machine,
      ended: ended && !endPrivate,
      hasPriorPublic: cursor.seq > 0,
      publicTurns,
      publicUsage,
      privateUsage,
    });

    // Beta.1 acknowledges truncated turns. Keep the cursor until segmented delivery is available.
    if (publicTurns.some((turn) => turn.text.length > 256000)) {
      logSidecar(dataDir, convId, "large turn needs segmented delivery; cursor held");
      return { posted: false, skipped: "large-turn" };
    }
    let lastAck;
    for (const payload of [publicPayload, privateUsagePayload]) {
      if (!payload) continue;
      let ack;
      try {
        ack = await post(url, payload, token);
      } catch {
        logSidecar(dataDir, convId, "ship failed (will retry)");
        return { posted: false, skipped: "post-failed" };
      }
      if (!ack || !ack.ok) {
        logSidecar(dataDir, convId, `ship not acked (status ${ack ? ack.status : "?"})`);
        return { posted: false, skipped: "not-acked", ack };
      }
      lastAck = ack;
    }

    cursor = {
      offset: nextOffset,
      seq: publicPayload ? nextSeq : cursor.seq,
      turnSeq: endTurnSeq,
      private: endPrivate,
      lastModel: extracted.lastModel,
      lastTotalUsage: extracted.lastTotalUsage,
      pendingCalls: endPrivate ? {} : extracted.pendingCalls,
      mirror: endPrivate ? null : extracted.mirror,
    };
    writeCursor(dataDir, convId, cursor);
    return lastAck ? { posted: true, ack: lastAck } : { posted: false, skipped: "no-new-turns" };
  } catch {
    logSidecar(dataDir, convId, "invalid rollout or unreadable file; cursor held");
    return { posted: false, skipped: "corrupt-jsonl" };
  }
}
export { cursorPath };
