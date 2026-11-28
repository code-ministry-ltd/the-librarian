// Antigravity `Stop` adapter — capture orchestrator (fail-soft, testable).
// Tails `transcriptPath` (preferring sibling `transcript_full.jsonl` when
// present so long messages are never middle-truncated) from a per-conversation
// byte-offset cursor, skips `[librarian:private=on]` spans forward-only, and
// advances the cursor only on a 2xx server ack.

import fs from "node:fs";
import path from "node:path";
import { cursorPath, pruneOldCursors, readCursor, writeCursor } from "./cursor.mjs";
import { deriveProject, serverSupportsJournal } from "./journal.mjs";
import { deriveTranscriptUrl, postDelta } from "./post.mjs";
import {
  buildPayload,
  completeLineBytes,
  entriesToTurns,
  filterPrivateSpans,
  parseCompleteEntries,
} from "./transcript.mjs";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SHIP_BYTES = 256 * 1024;
// Allow draining through consecutive tool-output-only (GENERIC) windows in a
// single Stop so heavy tool bursts don't strand the assistant's final reply.
const MAX_EMPTY_WINDOWS = 16;

/**
 * Resolve the plugin data dir: `${PLUGIN_DATA:-$HOME/.librarian/antigravity-plugin-data}`.
 *
 * @param {Record<string,string|undefined>} env
 * @returns {string}
 */
export function resolveDataDir(env) {
  const explicit = env && env.PLUGIN_DATA;
  if (explicit && explicit.trim()) return explicit;
  const home = (env && (env.HOME || env.USERPROFILE)) || ".";
  return path.join(home, ".librarian", "antigravity-plugin-data");
}

/**
 * True only when `LIBRARIAN_AUTO_SAVE` is the literal string `"false"` (case-insensitive).
 *
 * @param {Record<string,string|undefined>} env
 * @returns {boolean}
 */
export function isAutoSaveOff(env) {
  const raw = env && env.LIBRARIAN_AUTO_SAVE;
  return typeof raw === "string" && raw.trim().toLowerCase() === "false";
}

/**
 * Prefer sibling `transcript_full.jsonl` when Antigravity passes `transcript.jsonl`
 * so >4 KiB turns are read untruncated and private markers cannot be elided.
 *
 * @param {string} transcriptPath
 * @returns {string}
 */
export function resolveTranscriptPath(transcriptPath) {
  if (path.basename(transcriptPath) !== "transcript.jsonl") return transcriptPath;
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  try {
    if (fs.statSync(fullPath).isFile()) return fullPath;
  } catch {
    // Fall back to transcript.jsonl (parser still fails closed on truncated_fields).
  }
  return transcriptPath;
}

function logSidecar(dataDir, conversationId, message) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const line = `${new Date().toISOString()} [${conversationId ?? "?"}] ${message}\n`;
    fs.appendFileSync(path.join(dataDir, "capture.log"), line, "utf8");
  } catch {
    // Never let a sidecar log failure break the hook.
  }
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

/**
 * Run one capture pass for an Antigravity `Stop` hook invocation.
 *
 * @param {{conversationId?:string, conversation_id?:string, transcriptPath?:string,
 *          transcript_path?:string, agentId?:string, agent_id?:string,
 *          parentConversationId?:string, parent_conversation_id?:string,
 *          cwd?:string, hookEventName?:string, hook_event_name?:string}} hook
 * @param {Record<string,string|undefined>} env
 * @param {{post?: typeof postDelta}} [deps]
 * @returns {Promise<{posted:boolean, skipped?:string, ack?:{ok:boolean,status:number,buffered?:number}}>}
 */
export async function runCapture(hook, env, deps = {}) {
  const post = deps.post ?? postDelta;
  const dataDir = resolveDataDir(env);
  const h = hook && typeof hook === "object" ? hook : {};
  const conversationId = h.conversationId || h.conversation_id;

  if (isAutoSaveOff(env)) {
    return { posted: false, skipped: "disabled" };
  }

  if (isSubagentHook(h)) {
    return { posted: false, skipped: "subagent" };
  }

  pruneOldCursors(dataDir, PRUNE_MAX_AGE_MS, conversationId);

  try {
    if (!conversationId) {
      logSidecar(dataDir, conversationId, "skip: no conversationId on hook input");
      return { posted: false, skipped: "no-session" };
    }

    const url = deriveTranscriptUrl(env && env.LIBRARIAN_MCP_URL);
    const token = env && env.LIBRARIAN_AGENT_TOKEN;
    if (!url || !token) {
      logSidecar(
        dataDir,
        conversationId,
        "skip: LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN not set",
      );
      return { posted: false, skipped: "not-configured" };
    }

    const rawTranscriptPath = h.transcriptPath || h.transcript_path;
    if (!rawTranscriptPath) {
      logSidecar(dataDir, conversationId, "skip: no transcriptPath on hook input");
      return { posted: false, skipped: "no-transcript" };
    }

    const transcriptPath = resolveTranscriptPath(rawTranscriptPath);
    let size;
    try {
      size = fs.statSync(transcriptPath).size;
    } catch {
      logSidecar(dataDir, conversationId, "skip: transcriptPath unreadable (stat failed)");
      return { posted: false, skipped: "no-transcript" };
    }

    const prior = readCursor(dataDir, conversationId);
    const rotated = prior.offset > size;
    let start = rotated ? 0 : prior.offset;
    let currentPrivate = rotated ? false : prior.private;

    for (let windowCount = 0; windowCount < MAX_EMPTY_WINDOWS; windowCount += 1) {
      let buf = Buffer.alloc(0);
      const readLen = Math.min(size - start, MAX_SHIP_BYTES);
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
        // Hold the cursor rather than advancing into the middle of an oversized line
        // that could contain a `[librarian:private=on]` toggle.
        logSidecar(
          dataDir,
          conversationId,
          `skip: a single line exceeds MAX_SHIP_BYTES (${MAX_SHIP_BYTES}); cursor held`,
        );
        return { posted: false, skipped: "oversized-record" };
      }

      const completeBytes = buf.subarray(0, consumed);
      const chunk = completeBytes.toString("utf8");
      const nextOffset = start + consumed;

      const { entries, invalidLines } = parseCompleteEntries(chunk);
      if (invalidLines > 0) {
        // Hold the cursor on corrupt complete lines so a private toggle is never skipped.
        logSidecar(
          dataDir,
          conversationId,
          `skip: ${invalidLines} unparseable complete JSONL line(s); cursor held`,
        );
        return { posted: false, skipped: "invalid-transcript-line" };
      }

      const allTurns = entriesToTurns(entries);
      const { kept, endPrivate } = filterPrivateSpans(allTurns, { startPrivate: currentPrivate });

      const drainedToEof = nextOffset >= size;
      const ended = isSessionEnd(h) && drainedToEof;

      if (kept.length === 0 && !ended) {
        if (nextOffset > start || endPrivate !== currentPrivate) {
          writeCursor(dataDir, conversationId, {
            offset: nextOffset,
            seq: prior.seq,
            private: endPrivate,
          });
        }
        start = nextOffset;
        currentPrivate = endPrivate;
        if (drainedToEof || consumed === 0) {
          return { posted: false, skipped: "no-new-turns" };
        }
        continue;
      }

      const seq = prior.seq + 1;
      const project = serverSupportsJournal(dataDir) ? deriveProject(h.cwd) : null;
      const payload = buildPayload({ conversationId, seq, turns: kept, ended, project });

      let ack;
      try {
        ack = await post(url, payload, token);
      } catch (error) {
        logSidecar(
          dataDir,
          conversationId,
          `ship failed (transient, will retry): ${(error && error.message) || "network error"}`,
        );
        return { posted: false, skipped: "post-failed" };
      }

      if (!ack || !ack.ok) {
        logSidecar(
          dataDir,
          conversationId,
          `ship not acked (status ${ack ? ack.status : "?"}); cursor held, will retry`,
        );
        return { posted: false, skipped: "not-acked", ack };
      }

      writeCursor(dataDir, conversationId, { offset: nextOffset, seq, private: endPrivate });
      return { posted: true, ack };
    }

    return { posted: false, skipped: "no-new-turns" };
  } catch (error) {
    logSidecar(
      dataDir,
      conversationId,
      `unexpected error (no-op, fail-soft): ${(error && error.message) || "unknown"}`,
    );
    return { posted: false, skipped: "error" };
  }
}

export { cursorPath };
