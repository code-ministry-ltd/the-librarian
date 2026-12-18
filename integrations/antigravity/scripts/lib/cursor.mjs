// Antigravity capture adapter — atomic per-conversation cursor (0600 perms).
// Fail-closed on legacy/corrupt cursors (`offset > 0 && typeof private !== "boolean"`).

import fs from "node:fs";
import path from "node:path";
import { safeSegment } from "./capture-helpers.mjs";

const MAX_PENDING_CALLS = 32;

export function cursorsDir(dataDir) {
  return path.join(dataDir, "cursors");
}

export function cursorPath(dataDir, conversationId) {
  return path.join(cursorsDir(dataDir), safeSegment(conversationId));
}

function trimPendingCalls(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(-MAX_PENDING_CALLS)) {
    if (v && typeof v === "object" && typeof v.name === "string") {
      out[k] = { name: v.name, ts: typeof v.ts === "string" ? v.ts : undefined };
    }
  }
  return out;
}

export function freshCursor() {
  return { offset: 0, seq: 0, turnSeq: 0, private: false, pendingCalls: {} };
}

export function readCursor(dataDir, conversationId) {
  try {
    const raw = fs.readFileSync(cursorPath(dataDir, conversationId), "utf8");
    const parsed = JSON.parse(raw);
    const offset = Number.isInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : 0;
    if (offset > 0 && typeof parsed.private !== "boolean") return freshCursor();
    return {
      offset,
      seq: Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      turnSeq: Number.isInteger(parsed.turnSeq) && parsed.turnSeq >= 0 ? parsed.turnSeq : 0,
      private: parsed.private === true,
      pendingCalls: trimPendingCalls(parsed.pendingCalls),
    };
  } catch {
    return freshCursor();
  }
}

export function writeCursor(dataDir, conversationId, state) {
  try {
    const dir = cursorsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = cursorPath(dataDir, conversationId);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        offset: state.offset,
        seq: state.seq,
        turnSeq: state.turnSeq ?? 0,
        private: Boolean(state.private),
        pendingCalls: trimPendingCalls(state.pendingCalls),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } catch {
    // Fail-soft.
  }
}
