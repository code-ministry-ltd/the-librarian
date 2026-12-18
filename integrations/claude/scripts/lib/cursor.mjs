// Claude Code capture adapter — atomic per-session cursor (0600 perms).
// Fail-closed: a cursor with `offset > 0` and missing boolean `private` resets to
// fresh so legacy/corrupt cursors rescan from byte 0 rather than failing open.

import fs from "node:fs";
import path from "node:path";
import { safeSegment } from "./capture-helpers.mjs";

const MAX_PENDING_TOOLS = 32;
const MAX_SEEN_USAGE_IDS = 128;

export function cursorsDir(dataDir) {
  return path.join(dataDir, "cursors");
}

export function cursorPath(dataDir, sessionId) {
  return path.join(cursorsDir(dataDir), safeSegment(sessionId));
}

function trimPendingTools(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw).slice(-MAX_PENDING_TOOLS)) {
    if (v && typeof v === "object" && typeof v.name === "string") {
      out[k] = { name: v.name, ts: typeof v.ts === "string" ? v.ts : undefined };
    }
  }
  return out;
}

function trimSeenUsageIds(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v) => typeof v === "string" && v.length > 0).slice(-MAX_SEEN_USAGE_IDS);
}

export function freshCursor() {
  return { offset: 0, seq: 0, turnSeq: 0, private: false, pendingTools: {}, seenUsageIds: [] };
}

export function readCursor(dataDir, sessionId) {
  try {
    const raw = fs.readFileSync(cursorPath(dataDir, sessionId), "utf8");
    const parsed = JSON.parse(raw);
    const offset = Number.isInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : 0;
    // Fail closed if a legacy/corrupt cursor advances offset without a valid boolean `private`.
    if (offset > 0 && typeof parsed.private !== "boolean") return freshCursor();
    return {
      offset,
      seq: Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      turnSeq: Number.isInteger(parsed.turnSeq) && parsed.turnSeq >= 0 ? parsed.turnSeq : 0,
      private: parsed.private === true,
      pendingTools: trimPendingTools(parsed.pendingTools),
      seenUsageIds: trimSeenUsageIds(parsed.seenUsageIds),
    };
  } catch {
    return freshCursor();
  }
}

export function writeCursor(dataDir, sessionId, state) {
  try {
    const dir = cursorsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = cursorPath(dataDir, sessionId);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        offset: state.offset,
        seq: state.seq,
        turnSeq: state.turnSeq ?? 0,
        private: Boolean(state.private),
        pendingTools: trimPendingTools(state.pendingTools),
        seenUsageIds: trimSeenUsageIds(state.seenUsageIds),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } catch {
    // Non-critical state; self-heals via idempotent re-ship.
  }
}
