// OpenCode v2 in-memory per-session cursor store.
// Tracks `count` (finalized message index), `seq` (delta counter), `turnSeq`
// (monotonic explicit turn seq for idempotent SQLite dedupe).

export function makeCursorStore() {
  /** @type {Map<string, { count: number, seq: number, turnSeq: number }>} */
  const cursors = new Map();

  return {
    read(sessionId) {
      const c = cursors.get(sessionId);
      if (!c) return { count: 0, seq: 0, turnSeq: 0 };
      return {
        count: Number.isInteger(c.count) && c.count >= 0 ? c.count : 0,
        seq: Number.isInteger(c.seq) && c.seq >= 0 ? c.seq : 0,
        turnSeq: Number.isInteger(c.turnSeq) && c.turnSeq >= 0 ? c.turnSeq : 0,
      };
    },

    write(sessionId, state) {
      cursors.set(sessionId, {
        count: state.count,
        seq: state.seq,
        turnSeq: state.turnSeq ?? 0,
      });
    },
  };
}
