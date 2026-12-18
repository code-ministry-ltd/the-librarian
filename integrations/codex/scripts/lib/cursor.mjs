// Codex capture adapter — atomic per-session cursor (0600 perms).
// Fail-closed on legacy/corrupt cursors (`offset > 0 && typeof private !== "boolean"`).

import fs from "node:fs";
import path from "node:path";
import { safeSegment } from "./capture-helpers.mjs";

const MAX_PENDING_CALLS = 32;

export function cursorsDir(dataDir) {
  return path.join(dataDir, "cursors");
}

export function cursorPath(dataDir, convId) {
  return path.join(cursorsDir(dataDir), safeSegment(convId));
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

function sanitizeTotals(raw) {
  if (!raw || typeof raw !== "object") return null;
  const input = Number(raw.input_tokens);
  const cached = Number(raw.cached_input_tokens ?? 0);
  const output = Number(raw.output_tokens);
  const reasoning = Number(raw.reasoning_output_tokens ?? 0);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return {
    input_tokens: Math.max(0, Math.trunc(input)),
    cached_input_tokens: Math.max(0, Math.trunc(Number.isFinite(cached) ? cached : 0)),
    output_tokens: Math.max(0, Math.trunc(output)),
    reasoning_output_tokens: Math.max(0, Math.trunc(Number.isFinite(reasoning) ? reasoning : 0)),
  };
}

export function freshCursor() {
  return {
    offset: 0,
    seq: 0,
    turnSeq: 0,
    private: false,
    lastModel: null,
    lastTotalUsage: null,
    pendingCalls: {},
  };
}

export function readCursor(dataDir, convId) {
  try {
    const raw = fs.readFileSync(cursorPath(dataDir, convId), "utf8");
    const parsed = JSON.parse(raw);
    const offset = Number.isInteger(parsed.offset) && parsed.offset >= 0 ? parsed.offset : 0;
    if (offset > 0 && typeof parsed.private !== "boolean") return freshCursor();
    return {
      offset,
      legacy: offset > 0 && parsed.version !== 2,
      seq: Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0,
      turnSeq: Number.isInteger(parsed.turnSeq) && parsed.turnSeq >= 0 ? parsed.turnSeq : 0,
      private: parsed.private === true,
      lastModel: typeof parsed.lastModel === "string" && parsed.lastModel ? parsed.lastModel : null,
      lastTotalUsage: sanitizeTotals(parsed.lastTotalUsage),
      pendingCalls: trimPendingCalls(parsed.pendingCalls),
      mirror: parsed.mirror ?? null,
    };
  } catch {
    return freshCursor();
  }
}

export function writeCursor(dataDir, convId, state) {
  try {
    const dir = cursorsDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = cursorPath(dataDir, convId);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        version: 2,
        offset: state.offset,
        seq: state.seq,
        turnSeq: state.turnSeq ?? 0,
        private: Boolean(state.private),
        lastModel: state.lastModel || null,
        lastTotalUsage: sanitizeTotals(state.lastTotalUsage),
        pendingCalls: trimPendingCalls(state.pendingCalls),
        mirror: state.mirror ?? null,
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } catch {
    // Non-critical state; self-heals via idempotent re-ship.
  }
}
