import { expect } from "vitest";
import { migrate } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import { ingestTranscriptDelta } from "../src/ingest.js";
import {
  listSessions,
  MAX_CONTEXT_TURN_CHARS,
  MAX_READ_BATCH,
  MAX_SEARCH_QUERY_CHARS,
  MAX_WINDOW_TURNS,
  querySessions,
  readSession,
  RetrievalError,
  searchSessions,
} from "../src/retrieval.js";
import { HourlyRowsReadBudget, SqlGuardError } from "../src/sql-guard.js";

function seed20SyntheticSessions(db: SqlDb): void {
  migrate(db);

  const harnesses = ["claude", "codex", "pi", "opencode", "hermes"] as const;
  const projects = ["the-librarian", "the-archivist", "billing-api"] as const;
  const machines = ["workstation", "laptop"] as const;

  for (let i = 1; i <= 20; i++) {
    const id = `syn-${String(i).padStart(2, "0")}`;
    const day = String(i).padStart(2, "0");
    const harness = harnesses[(i - 1) % harnesses.length]!;
    const project = projects[(i - 1) % projects.length]!;
    const machine = machines[(i - 1) % machines.length]!;
    const memberId = i <= 15 ? "alice" : "bob";

    const turns = [
      {
        seq: 1,
        role: "user" as const,
        ts: `2026-12-${day}T09:00:00.000Z`,
        text: `Session ${i} goal: investigate ${project} performance on ${harness}.`,
      },
      {
        seq: 2,
        role: "assistant" as const,
        ts: `2026-12-${day}T09:01:00.000Z`,
        text:
          i === 7
            ? "Observed exact crash token ERR_WORKERD_418::QUOTA during DO migration."
            : i === 12
              ? `Long context before failure: ${"c".repeat(MAX_CONTEXT_TURN_CHARS + 120)}`
              : `Checked SQLite indexing strategy for ${project} batch ${i}.`,
      },
      {
        seq: 3,
        role: "tool" as const,
        ts: `2026-12-${day}T09:02:00.000Z`,
        text:
          i === 12
            ? "bash(pnpm test) -> error (exit 1)\nAssertionError: expected 200 to be 429 in rate limiter"
            : "read_file(/repo/src/index.ts, 42 lines) -> ok",
        tool_name: i === 12 ? "bash" : "read_file",
        tool_ok: i !== 12,
      },
      {
        seq: 4,
        role: "assistant" as const,
        ts: `2026-12-${day}T09:03:00.000Z`,
        text:
          i === 12 ? "After-failure recovery note for rate limiter." : `Wrap-up for session ${i}.`,
      },
    ];

    ingestTranscriptDelta(
      db,
      {
        conv_id: id,
        harness,
        project,
        machine,
        turns,
        usage: [
          {
            id: `u-${id}`,
            ts: `2026-12-${day}T09:02:05.000Z`,
            model: harness === "pi" ? "llama-swap/qwen3.8-flash-next" : "anthropic/claude-opus-4-6",
            input_uncached: 100 * i,
            cache_read: 500 * i,
            output: 50 * i,
          },
        ],
        ended: true,
      },
      { memberId, nowIso: `2026-12-${day}T09:05:00.000Z` },
    );
  }

  // Title/summary on syn-05 with unique word "kestrel" NOT in its turns.
  db.exec(`UPDATE sessions SET title = ?, summary = ? WHERE id = 'syn-05'`, [
    "Kestrel rollout triage",
    "Diagnosed cold-start latency spikes after enabling kestrel cache.",
  ]);

  // Title/summary on syn-06 ALSO mentioning "SQLite" (which already appears in syn-06's turns -> tests dedupe,
  // plus a later turn outside [from, to] to test date-bounded NOT IN exclusion).
  db.exec(`UPDATE sessions SET title = ?, summary = ? WHERE id = 'syn-06'`, [
    "SQLite migration notes",
    "Summary mentioning SQLite and falcon.",
  ]);
  ingestTranscriptDelta(
    db,
    {
      conv_id: "syn-06",
      harness: "claude",
      project: "billing-api",
      turns: [
        {
          seq: 5,
          role: "assistant",
          ts: "2026-12-28T10:00:00.000Z",
          text: "Late turn mentioning falcon.",
        },
      ],
    },
    { memberId: "alice" },
  );

  // syn-10: Compacted session with > MAX_WINDOW_TURNS (110) post-compaction turns
  // to verify resume keeps the compaction marker + the TRUE NEWEST tail (seq 116) with truncated=true!
  const manyPostCompaction = [
    {
      seq: 5,
      role: "user" as const,
      ts: "2026-12-10T09:04:00.000Z",
      text: "Second opening goal detail.",
    },
    {
      seq: 6,
      role: "compaction" as const,
      ts: "2026-12-10T09:10:00.000Z",
      text: "Compacted summary: auth migration 80% done.",
    },
    ...Array.from({ length: 110 }, (_, idx) => ({
      seq: 7 + idx,
      role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      ts: `2026-12-10T10:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000Z`,
      text: `Post-compaction step ${7 + idx}`,
    })),
  ];
  ingestTranscriptDelta(
    db,
    {
      conv_id: "syn-10",
      harness: "hermes",
      project: "the-librarian",
      machine: "laptop",
      turns: manyPostCompaction,
    },
    { memberId: "alice" },
  );

  // syn-11: Uncompacted session with > MAX_WINDOW_TURNS (110) short turns
  // to verify resumed_from="tail" AND truncated=true even when all 100 fit in char budget!
  const manyUncompactedShort = Array.from({ length: 110 }, (_, idx) => ({
    seq: 5 + idx,
    role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    ts: `2026-12-11T10:${String(Math.floor(idx / 60)).padStart(2, "0")}:${String(idx % 60).padStart(2, "0")}.000Z`,
    text: `Short step ${5 + idx}`,
  }));
  ingestTranscriptDelta(
    db,
    {
      conv_id: "syn-11",
      harness: "claude",
      project: "the-archivist",
      machine: "workstation",
      turns: manyUncompactedShort,
    },
    { memberId: "alice" },
  );

  // syn-13: Sparse seq gap (seq 1, 2, 3, 4, then 10) + one giant turn at seq 10
  // to verify readSession(mode="window") has_more=false on sparse gaps and single oversized turns!
  ingestTranscriptDelta(
    db,
    {
      conv_id: "syn-13",
      harness: "pi",
      project: "the-librarian",
      turns: [
        { seq: 10, role: "assistant", ts: "2026-12-13T10:00:00.000Z", text: "G".repeat(2500) },
      ],
    },
    { memberId: "alice" },
  );
}

/**
 * Shared dual-runtime 20-session synthetic retrieval + telemetry contract.
 * Runs on BOTH Node 24 (`node:sqlite` readOnly) and Cloudflare `workerd` DO SQLite.
 */
export function runRetrievalContract(createDb: () => SqlDb): void {
  const db = createDb();
  seed20SyntheticSessions(db);

  const baseTime = Date.UTC(2026, 11, 20, 12, 0, 0);
  const aliceClaude = { memberId: "alice", harness: "claude", model: "opus-4.6" };
  const bobPi = { memberId: "bob", harness: "pi", model: "qwen3.8-flash-next" };

  // 1. list_sessions: sorting, count_only, ISO date normalization (no ms), project/harness/member filters, token totals.
  const newest = listSessions(db, { limit: 5 }, { caller: aliceClaude, nowMs: baseTime });
  expect(newest.total_count).toBe(20);
  expect(newest.returned).toBe(5);
  expect(newest.has_more).toBe(true);
  expect(newest.sessions[0]?.session_id).toBe("syn-20");
  expect(newest.sessions[0]?.total_tokens).toBe(20 * (100 + 500 + 50));

  const isoNoMs = listSessions(
    db,
    { sort: "oldest", from: "2026-12-05T09:00:00Z", to: "2026-12-06", limit: 10 },
    { caller: aliceClaude, nowMs: baseTime + 1000 },
  );
  expect(isoNoMs.total_count).toBe(2);
  expect(isoNoMs.sessions.map((s) => s.session_id)).toEqual(["syn-05", "syn-06"]);
  expect(isoNoMs.sessions[0]?.title).toBe("Kestrel rollout triage");
  expect(isoNoMs.sessions[0]?.summary).toContain("kestrel cache");

  const countOnly = listSessions(
    db,
    { member_id: "bob", count_only: true },
    { caller: aliceClaude, nowMs: baseTime + 2000 },
  );
  expect(countOnly.total_count).toBe(5);
  expect(countOnly.sessions).toEqual([]);

  const failedOnly = listSessions(
    db,
    { has_failed_tools: true },
    { caller: aliceClaude, nowMs: baseTime + 2500 },
  );
  expect(failedOnly.total_count).toBe(1);
  expect(failedOnly.sessions.map((s) => s.session_id)).toEqual(["syn-12"]);

  // 2. search_sessions: FTS5 + context_before/after + MAX_CONTEXT_TURN_CHARS + scope="turns" + exact + OR/NOT title match + FTS syntax errors.
  const ftsRateLimiter = searchSessions(
    db,
    { query: "rate limiter", scope: "tools", tool_ok: false, context_turns: 1 },
    { caller: aliceClaude, nowMs: baseTime + 10_000 },
  );
  expect(ftsRateLimiter.total_matches).toBe(1);
  expect(ftsRateLimiter.matches[0]?.session_id).toBe("syn-12");
  expect(ftsRateLimiter.matches[0]?.tool_name).toBe("bash");
  expect(ftsRateLimiter.matches[0]?.tool_ok).toBe(0);
  expect(ftsRateLimiter.matches[0]?.context_before?.map((c) => c.seq)).toEqual([2]);
  expect(ftsRateLimiter.matches[0]?.context_before?.[0]?.text.length).toBeLessThanOrEqual(
    MAX_CONTEXT_TURN_CHARS,
  );
  expect(ftsRateLimiter.matches[0]?.context_after?.map((c) => c.seq)).toEqual([4]);

  // `scope: "turns"` excludes tool turns (AssertionError only appears in tool turn seq 3).
  const turnsOnly = searchSessions(
    db,
    { query: "AssertionError", scope: "turns" },
    { caller: aliceClaude, nowMs: baseTime + 20_000 },
  );
  expect(turnsOnly.total_matches).toBe(0);

  // `mode: "exact"` finds literal symbol `ERR_WORKERD_418::QUOTA` and enforces sqlBudget!
  const exactBudget = new HourlyRowsReadBudget(10_000);
  const exactRes = searchSessions(
    db,
    { query: "ERR_WORKERD_418::QUOTA", mode: "exact", context_turns: 0 },
    { caller: aliceClaude, sqlBudget: exactBudget, nowMs: baseTime + 30_000 },
  );
  expect(exactRes.total_matches).toBe(1);
  expect(exactRes.matches[0]?.session_id).toBe("syn-07");
  expect(exactRes.matches[0]?.snippet).toContain("«ERR_WORKERD_418::QUOTA»");
  expect(exactRes.matches[0]?.context_before).toBeUndefined();
  expect(exactBudget.getUsage("alice", baseTime + 30_000).used).toBeGreaterThan(0);

  // Title/summary FTS5 boolean operators (`OR` and `NOT`) + date-bounded NOT IN exclusion!
  const orMeta = searchSessions(
    db,
    { query: "kestrel OR nonexistentword", scope: "all" },
    { caller: aliceClaude, nowMs: baseTime + 40_000 },
  );
  expect(
    orMeta.matches.some((m) => m.session_id === "syn-05" && m.match_source === "session_meta"),
  ).toBe(true);

  const notMeta = searchSessions(
    db,
    { query: "kestrel NOT noise", scope: "all" },
    { caller: aliceClaude, nowMs: baseTime + 45_000 },
  );
  expect(notMeta.total_matches).toBe(1);
  expect(notMeta.matches[0]?.session_id).toBe("syn-05");

  // Date-bounded `NOT IN`: syn-06's turn mentioning "falcon" is on Dec 28 (outside Dec 06),
  // so searching "falcon" with `to: "2026-12-06"` STILL finds syn-06 via its summary!
  const dateBoundedMeta = searchSessions(
    db,
    { query: "falcon", scope: "all", from: "2026-12-06", to: "2026-12-06" },
    { caller: aliceClaude, nowMs: baseTime + 46_000 },
  );
  expect(dateBoundedMeta.total_matches).toBe(1);
  expect(dateBoundedMeta.matches[0]?.session_id).toBe("syn-06");
  expect(dateBoundedMeta.matches[0]?.match_source).toBe("session_meta");

  // Session matching BOTH turns AND title ("SQLite" on syn-06) is NOT double-counted as session_meta.
  const dedupedTurnAndTitle = searchSessions(
    db,
    { query: "SQLite", session_id: "syn-06", scope: "all" },
    { caller: aliceClaude, nowMs: baseTime + 47_000 },
  );
  expect(dedupedTurnAndTitle.matches.every((m) => m.match_source === "turn")).toBe(true);

  // FTS5 syntax errors (both unterminated quote AND `"*"` unknown special query) -> `FTS_SYNTAX`.
  for (const badFts of ['"unterminated phrase OR', "*"]) {
    let syntaxErr: unknown;
    try {
      searchSessions(
        db,
        { query: badFts, mode: "fts" },
        { caller: aliceClaude, nowMs: baseTime + 48_000 },
      );
    } catch (err) {
      syntaxErr = err;
    }
    expect(syntaxErr).toBeInstanceOf(RetrievalError);
    expect((syntaxErr as RetrievalError).code).toBe("FTS_SYNTAX");
  }

  // Invalid search inputs (empty & >500 chars).
  for (const badQ of ["   ", "a".repeat(MAX_SEARCH_QUERY_CHARS + 1)]) {
    let errCaught: unknown;
    try {
      searchSessions(db, { query: badQ }, { recordTelemetry: false });
    } catch (err) {
      errCaught = err;
    }
    expect(errCaught).toBeInstanceOf(RetrievalError);
    expect((errCaught as RetrievalError).code).toBe("INVALID_INPUT");
  }

  // Independent 60-second consecutive_search window expiration test (NO intervening other tool!):
  // Bob runs 2 searches 10s apart (streaks 1 -> 2), then a 3rd search 70s later (resets to 1!),
  // then an intervening `read_session` within 10s followed by a 4th search 5s later (resets to 1!).
  searchSessions(db, { query: "SQLite" }, { caller: bobPi, nowMs: baseTime + 100_000 });
  searchSessions(db, { query: "SQLite" }, { caller: bobPi, nowMs: baseTime + 110_000 });
  searchSessions(db, { query: "SQLite" }, { caller: bobPi, nowMs: baseTime + 180_000 });
  readSession(
    db,
    { reads: [{ session_id: "syn-16", mode: "window", from_seq: 1, to_seq: 2 }] },
    { caller: bobPi, nowMs: baseTime + 185_000 },
  );
  searchSessions(db, { query: "SQLite" }, { caller: bobPi, nowMs: baseTime + 190_000 });

  const bobSearchStreaks = db.exec<{ consecutive_search: number; rows_read: number }>(
    `SELECT consecutive_search, rows_read FROM mcp_events
       WHERE member_id = 'bob' AND tool = 'search_sessions' ORDER BY id ASC`,
  ).rows;
  expect(bobSearchStreaks.map((r) => r.consecutive_search)).toEqual([1, 2, 1, 1]);
  expect(bobSearchStreaks[0]?.rows_read).toBeGreaterThan(0);

  // 3. read_session: window pagination, sparse gap has_more=false, single oversized turn has_more=false,
  //    and mode: "resume" across >100-turn compacted, >100-turn uncompacted, and short full sessions.
  const windowChecks = readSession(
    db,
    {
      reads: [
        { session_id: "syn-10", mode: "window", around_seq: 6, window: 1 },
        { session_id: "syn-13", mode: "window", from_seq: 1, to_seq: 4 },
        { session_id: "syn-13", mode: "window", from_seq: 10, to_seq: 10, max_chars: 600 },
        { session_id: "syn-01", mode: "window", from_seq: 1, to_seq: 4, max_chars: 500 },
        { session_id: "does-not-exist", mode: "window" },
      ],
    },
    { caller: aliceClaude, nowMs: baseTime + 200_000 },
  );
  expect(windowChecks.reads[0]?.turns.map((t) => t.seq)).toEqual([5, 6, 7]);
  expect(windowChecks.reads[1]?.has_more).toBe(false); // sparse gap 4..10 inside [1,4] has no more rows
  expect(windowChecks.reads[2]?.truncated).toBe(true); // single oversized turn text-truncated
  expect(windowChecks.reads[2]?.has_more).toBe(false); // no more rows after seq 10 in [10,10]!
  expect(windowChecks.reads[2]?.next_seq).toBeNull();
  expect(windowChecks.reads[4]?.found).toBe(false);

  // Resume on >100-turn compacted session (`syn-10`): MUST keep compaction marker (seq 6) AND the
  // TRUE NEWEST tail (ending at seq 116) with `truncated: true`!
  const resumeBatch = readSession(
    db,
    {
      reads: [
        { session_id: "syn-10", mode: "resume" },
        { session_id: "syn-11", mode: "resume" },
        { session_id: "syn-01", mode: "resume" },
      ],
    },
    { caller: aliceClaude, nowMs: baseTime + 205_000 },
  );

  const compacted = resumeBatch.reads[0]!;
  expect(compacted.resumed_from).toBe("compaction");
  expect(compacted.truncated).toBe(true);
  expect(compacted.opening_prompts?.map((t) => t.seq)).toEqual([1, 5]);
  expect(compacted.turns[0]?.seq).toBe(6); // compaction marker preserved!
  expect(compacted.turns.at(-1)?.seq).toBe(116); // newest post-compaction turn preserved!
  expect(compacted.turns.length).toBeLessThanOrEqual(MAX_WINDOW_TURNS + 1);

  const uncompactedOver100 = resumeBatch.reads[1]!;
  expect(uncompactedOver100.resumed_from).toBe("tail");
  expect(uncompactedOver100.truncated).toBe(true); // >100 short turns dropped by row limit!
  expect(uncompactedOver100.opening_prompts?.map((t) => t.seq)).toEqual([1, 5]);
  expect(uncompactedOver100.turns.at(-1)?.seq).toBe(114);

  const shortFull = resumeBatch.reads[2]!;
  expect(shortFull.resumed_from).toBe("full");
  expect(shortFull.truncated).toBe(false);
  expect(shortFull.opening_prompts).toEqual([]);
  expect(shortFull.turns.map((t) => t.seq)).toEqual([1, 2, 3, 4]);

  // Invalid readSession inputs (`reads: []`, blank `session_id`, `> MAX_READ_BATCH`).
  for (const badReads of [
    [],
    [{ session_id: "   " }],
    Array.from({ length: MAX_READ_BATCH + 1 }, (_, i) => ({ session_id: `syn-0${i + 1}` })),
  ]) {
    let batchErr: unknown;
    try {
      readSession(db, { reads: badReads }, { recordTelemetry: false });
    } catch (err) {
      batchErr = err;
    }
    expect(batchErr).toBeInstanceOf(RetrievalError);
    expect((batchErr as RetrievalError).code).toBe("INVALID_INPUT");
  }

  // 4. query_sessions + ROW_BUDGET telemetry + `recordTelemetry: false`.
  const tinyBudget = new HourlyRowsReadBudget(5);
  const sqlOk = querySessions(
    db,
    { sql: "SELECT harness, count(*) AS cnt FROM sessions GROUP BY harness ORDER BY harness" },
    { caller: aliceClaude, sqlBudget: tinyBudget, nowMs: baseTime + 210_000 },
  );
  expect(sqlOk.rowCount).toBe(5);

  let budgetErr: unknown;
  try {
    querySessions(
      db,
      { sql: "SELECT id FROM sessions LIMIT 1" },
      { caller: aliceClaude, sqlBudget: tinyBudget, nowMs: baseTime + 211_000 },
    );
  } catch (err) {
    budgetErr = err;
  }
  expect(budgetErr).toBeInstanceOf(SqlGuardError);
  expect((budgetErr as SqlGuardError).code).toBe("ROW_BUDGET");

  // Also verify `mode: "exact"` respects the same exhausted budget.
  let exactBudgetErr: unknown;
  try {
    searchSessions(
      db,
      { query: "SQLite", mode: "exact" },
      { caller: aliceClaude, sqlBudget: tinyBudget, nowMs: baseTime + 212_000 },
    );
  } catch (err) {
    exactBudgetErr = err;
  }
  expect(exactBudgetErr).toBeInstanceOf(SqlGuardError);
  expect((exactBudgetErr as SqlGuardError).code).toBe("ROW_BUDGET");

  const sqlEvents = db.exec<{ ok: number; error_code: string | null; rows_read: number }>(
    `SELECT ok, error_code, rows_read FROM mcp_events WHERE tool = 'query_sessions' ORDER BY id ASC`,
  ).rows;
  expect(sqlEvents).toHaveLength(2);
  expect(sqlEvents[0]?.ok).toBe(1);
  expect(sqlEvents[0]?.rows_read).toBeGreaterThanOrEqual(5);
  expect(sqlEvents[1]?.ok).toBe(0);
  expect(sqlEvents[1]?.error_code).toBe("ROW_BUDGET");

  // `recordTelemetry: false` writes zero rows to `mcp_events`.
  const beforeCount = db.exec<{ cnt: number }>(`SELECT count(*) AS cnt FROM mcp_events`).rows[0]!
    .cnt;
  listSessions(db, { limit: 1 }, { recordTelemetry: false });
  const afterCount = db.exec<{ cnt: number }>(`SELECT count(*) AS cnt FROM mcp_events`).rows[0]!
    .cnt;
  expect(afterCount).toBe(beforeCount);
}
