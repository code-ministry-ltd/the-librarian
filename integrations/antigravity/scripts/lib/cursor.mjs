// Antigravity `Stop` adapter — per-conversation byte-offset cursor.
// Keyed strictly by `conversationId` (never `$USER` or `cwd`) so concurrent
// sessions stay isolated. Written atomically via tmp + rename; age-pruned.

import fs from "node:fs";
import path from "node:path";

/** @param {string} dataDir */
export function cursorsDir(dataDir) {
  return path.join(dataDir, "cursors");
}

function safeSegment(conversationId) {
  const cleaned = String(conversationId ?? "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 200);
  return cleaned || "unknown";
}

/** @param {string} dataDir @param {string} conversationId */
export function cursorPath(dataDir, conversationId) {
  return path.join(cursorsDir(dataDir), safeSegment(conversationId));
}

/**
 * Read a conversation's cursor. Missing or corrupt files default to a fresh start.
 *
 * @param {string} dataDir
 * @param {string} conversationId
 * @returns {{offset:number, seq:number, private:boolean}}
 */
export function readCursor(dataDir, conversationId) {
  const fresh = { offset: 0, seq: 0, private: false };
  try {
    const raw = fs.readFileSync(cursorPath(dataDir, conversationId), "utf8");
    const parsed = JSON.parse(raw);
    return {
      offset: Number.isInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : 0,
      seq: Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      private: parsed.private === true,
    };
  } catch {
    return fresh;
  }
}

/**
 * Persist a conversation's cursor atomically. Fail-soft on write error.
 *
 * @param {string} dataDir
 * @param {string} conversationId
 * @param {{offset:number, seq:number, private:boolean}} state
 */
export function writeCursor(dataDir, conversationId, state) {
  try {
    const dir = cursorsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const target = cursorPath(dataDir, conversationId);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        offset: state.offset,
        seq: state.seq,
        private: Boolean(state.private),
      }),
      "utf8",
    );
    fs.renameSync(tmp, target);
  } catch {
    // Non-critical state; a lost cursor self-heals via re-ship + dedup.
  }
}

/**
 * Age-based cursor pruning (~7 days default). Never clears live sibling cursors.
 *
 * @param {string} dataDir
 * @param {number} [maxAgeMs]
 */
export function pruneOldCursors(dataDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const dir = cursorsDir(dataDir);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.rmSync(file, { force: true });
      }
    } catch {
      // Concurrent rotation — skip fail-soft.
    }
  }
}
