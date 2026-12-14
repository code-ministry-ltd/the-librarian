// Pi per-session capture state (atomic 0600 file, fail-closed on legacy/corrupt state).

import fs from "node:fs";
import path from "node:path";
import { pruneOldCursors, safeSegment } from "./capture-helpers.mjs";

interface CaptureState {
  seq: number;
  turnSeq: number;
  private: boolean;
  hasPublic: boolean;
}

function stateDir(dataDir: string): string {
  return path.join(dataDir, "cursors");
}

export function statePath(dataDir: string, convId: string): string {
  return path.join(stateDir(dataDir), safeSegment(convId));
}

function freshCaptureState(): CaptureState {
  return { seq: 0, turnSeq: 0, private: false, hasPublic: false };
}

export function readCaptureState(dataDir: string, convId: string): CaptureState {
  try {
    const raw = fs.readFileSync(statePath(dataDir, convId), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const seq =
      typeof parsed.seq === "number" && Number.isInteger(parsed.seq) && parsed.seq >= 0
        ? parsed.seq
        : 0;
    // Fail closed if a legacy/corrupt state file advanced seq without an explicit boolean `private`.
    if (seq > 0 && typeof parsed.private !== "boolean") return freshCaptureState();
    return {
      seq,
      turnSeq:
        typeof parsed.turnSeq === "number" &&
        Number.isInteger(parsed.turnSeq) &&
        parsed.turnSeq >= 0
          ? parsed.turnSeq
          : 0,
      private: parsed.private === true,
      hasPublic: typeof parsed.hasPublic === "boolean" ? parsed.hasPublic : seq > 0,
    };
  } catch {
    return freshCaptureState();
  }
}

export function writeCaptureState(dataDir: string, convId: string, state: CaptureState): void {
  try {
    const dir = stateDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = statePath(dataDir, convId);
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        seq: state.seq,
        turnSeq: state.turnSeq,
        private: Boolean(state.private),
        hasPublic: Boolean(state.hasPublic),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } catch {
    // Non-critical state; self-heals via idempotent re-ship.
  }
}

export function pruneOldState(dataDir: string, maxAgeMs: number, keepId?: string): void {
  pruneOldCursors(dataDir, maxAgeMs, keepId ?? null);
}
