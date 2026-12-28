import { expect } from "vitest";
import { getUsageAnalytics } from "../src/analytics.js";
import { migrate } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import {
  deleteSession,
  ingestTranscriptDelta,
  IngestValidationError,
  MAX_FIRST_PROMPT_CHARS,
  MAX_TURN_TEXT_CHARS,
  MAX_TURNS_PER_DELTA,
  MAX_USAGE_PER_DELTA,
  PRIVATE_OFF_MARKER,
  PRIVATE_ON_MARKER,
  type TranscriptDeltaInput,
} from "../src/ingest.js";

const mk = (...parts: string[]) => parts.join("");

function expectIngestError(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(IngestValidationError);
    expect((err as IngestValidationError).code).toBe(expectedCode);
    return;
  }
  expect.unreachable(`Expected IngestValidationError(${expectedCode})`);
}

/**
 * Shared real-SQLite ingestion, incremental multi-delta updates, privacy, dedupe,
 * cross-member authz, usage_daily parity, and cascade hard-delete contract.
 * Runs on BOTH Node (`node:sqlite`) and Cloudflare `workerd` DO SQLite.
 */
export function runIngestContract(createDb: () => SqlDb): void {
  const db = createDb();
  migrate(db);
  checkSnapshot(db);

  // Multiple new and repeated usage events share rollups without losing individual records.
  const batch = {
    conv_id: "batch-rollup",
    harness: "batch-test",
    turns: [{ role: "user" as const, text: "Batch accounting", ts: "2026-12-14T00:00:00Z" }],
    usage: [
      { id: "batch-a", ts: "2026-12-14T00:00:00Z", model: "batch-model", output: 3, cost_usd: 0.1 },
      { id: "batch-b", ts: "2026-12-14T01:00:00Z", model: "batch-model", output: 5, cost_usd: 0.2 },
      { id: "batch-c", ts: "2026-12-15T00:00:00Z", model: "batch-model", output: 7, cost_usd: 0.3 },
    ],
  };
  expect(ingestTranscriptDelta(db, batch).usageInserted).toBe(3);
  expect(ingestTranscriptDelta(db, batch).usageDeduplicated).toBe(3);
  const mixed = ingestTranscriptDelta(db, {
    ...batch,
    turns: [],
    usage: [
      batch.usage[0]!,
      {
        id: "batch-d",
        ts: "2026-12-14T02:00:00Z",
        model: "batch-model",
        input_uncached: 11,
        cache_read: 12,
        cache_write: 13,
        output: 14,
        reasoning: 15,
        cost_usd: 0.4,
      },
    ],
  });
  expect(mixed.usageInserted).toBe(1);
  expect(mixed.usageDeduplicated).toBe(1);
  const totals = db.exec<{
    day: string;
    call_count: number;
    output: number;
    input_uncached: number;
    cache_read: number;
    cache_write: number;
    reasoning: number;
    cost_usd_exact: number;
  }>(
    "SELECT day, call_count, output, input_uncached, cache_read, cache_write, reasoning, cost_usd_exact FROM usage_daily WHERE model = ? ORDER BY day",
    ["batch-model"],
  ).rows;
  expect(totals).toHaveLength(2);
  expect(totals[0]).toMatchObject({
    day: "2026-12-14",
    call_count: 3,
    output: 22,
    input_uncached: 11,
    cache_read: 12,
    cache_write: 13,
    reasoning: 15,
  });
  expect(totals[0]?.cost_usd_exact).toBeCloseTo(0.7);
  expect(totals[1]).toMatchObject({ day: "2026-12-15", call_count: 1, output: 7 });
  expect(db.exec("SELECT id FROM usage_events WHERE model = ?", ["batch-model"]).rows).toHaveLength(
    4,
  );
  deleteSession(db, "batch-rollup");

  const secretToken = mk("gh", "p_", "z".repeat(36));

  // 1. Happy path + incremental multi-delta session lifecycle:
  //    Delta 1 (initial turns + usage, not yet ended), then Delta 2 (auto-sequenced turns,
  //    earlier started_at backfill, compaction advance, ended=true), then Delta 3 (idempotent replay + conflicting seq).
  const delta1 = {
    conv_id: "conv-1",
    harness: "Claude",
    project: "the-librarian",
    machine: "workstation",
    member_id: "spoofed-member",
    turns: [
      {
        seq: 1,
        role: "user" as const,
        ts: "2026-12-13T10:00:00.000Z",
        text: `Fix auth using token=${secretToken} on workerd`,
        tool_name: "ignored_on_user",
        tool_ok: true,
      },
      {
        seq: 2,
        role: "tool" as const,
        ts: "2026-12-13T10:00:05.000Z",
        text: "bash(pnpm test) -> error (exit 1)\nSQLITE_CONSTRAINT",
        tool_name: "bash",
        tool_ok: false,
      },
    ],
    usage: [
      {
        id: "msg_001",
        ts: "2026-12-13T10:00:06.000Z",
        model: "anthropic/claude-opus-4-6-20260901",
        provider: "anthropic",
        input_uncached: 1200,
        cache_read: 8000,
        cache_write: 400,
        output: 350,
        reasoning: 50,
        cost_usd: 0.042,
      },
    ],
  };

  const r1 = ingestTranscriptDelta(db, delta1, {
    memberId: "real-member",
    nowIso: "2026-12-13T10:00:10.000Z",
  });
  expect(r1).toEqual({
    sessionId: "conv-1",
    turnsInserted: 2,
    turnsDeduplicated: 0,
    droppedPrivateTurns: 0,
    usageInserted: 1,
    usageDeduplicated: 0,
    redactedSecrets: 1,
    ended: false,
  });

  // Verify non-tool turns have tool_name/tool_ok stripped to NULL.
  const userTurnRow = db.exec<{ tool_name: string | null; tool_ok: number | null }>(
    `SELECT tool_name, tool_ok FROM turns WHERE session_id = 'conv-1' AND seq = 1`,
  ).rows[0]!;
  expect(userTurnRow).toEqual({ tool_name: null, tool_ok: null });

  // Delta 2: incremental turns with omitted `seq` (auto-incrementing to 3 & 4),
  // earlier `started_at` backfill, compaction turn, per-event `usage.is_private: true`, and `ended: true`.
  const r2 = ingestTranscriptDelta(
    db,
    {
      conv_id: "conv-1",
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      turns: [
        {
          role: "compaction",
          ts: "2026-12-13T09:59:00.000Z",
          text: "Context compacted after fixing schema.",
        },
        {
          role: "user",
          ts: "2026-12-13T10:06:00.000Z",
          text: "Later prompt that must NOT overwrite first_prompt",
        },
        {
          role: "assistant",
          ts: "2026-12-13T10:06:01.000Z",
          text: "Resolved the workerd migration constraint.",
        },
      ],
      usage: [
        {
          id: "msg_002",
          ts: "2026-12-13T10:06:02.000Z",
          model: "anthropic/claude-opus-4-6-20260901",
          provider: "anthropic",
          input_uncached: 800,
          cache_read: 10000,
          cache_write: 0,
          output: 250,
          reasoning: 0,
          cost_usd: 0.018,
        },
        {
          id: "msg_002_priv",
          ts: "2026-12-13T10:06:03.000Z",
          model: "anthropic/claude-opus-4-6-20260901",
          is_private: true,
          input_uncached: 100,
          output: 50,
          cost_usd: 0.002,
        },
      ],
      ended: true,
    },
    { memberId: "real-member", nowIso: "2026-12-13T10:06:05.000Z" },
  );
  expect(r2.turnsInserted).toBe(3);
  expect(r2.usageInserted).toBe(2);
  expect(r2.ended).toBe(true);

  const sess = db.exec<{
    member_id: string | null;
    harness: string;
    started_at: string;
    ended_at: string | null;
    turn_count: number;
    last_seq: number;
    last_compaction_seq: number | null;
    first_prompt: string | null;
  }>(`SELECT * FROM sessions WHERE id = 'conv-1'`).rows[0]!;
  expect(sess.member_id).toBe("real-member");
  expect(sess.harness).toBe("claude");
  expect(sess.started_at).toBe("2026-12-13T09:59:00.000Z");
  expect(sess.ended_at).toBe("2026-12-13T10:06:05.000Z");
  expect(sess.turn_count).toBe(5);
  expect(sess.last_seq).toBe(5);
  expect(sess.last_compaction_seq).toBe(3);
  expect(sess.first_prompt).not.toContain(secretToken);
  expect(sess.first_prompt).toContain("[REDACTED:github-token]");
  expect(sess.first_prompt).not.toContain("Later prompt");

  // Per-event `is_private: true` usage inside a non-private delta is stored anonymously.
  const perEventPriv = db.exec<{
    is_private: number;
    session_id: string | null;
    project: string | null;
  }>(`SELECT is_private, session_id, project FROM usage_events WHERE id = 'msg_002_priv'`).rows[0]!;
  expect(perEventPriv).toEqual({ is_private: 1, session_id: null, project: null });

  // Conflicting duplicate seq=5 with role='compaction' is ignored and MUST NOT advance last_compaction_seq,
  // and replaying ended=true preserves original ended_at.
  const replay = ingestTranscriptDelta(
    db,
    {
      ...delta1,
      turns: [...delta1.turns, { seq: 5, role: "compaction", text: "conflicting duplicate seq" }],
      ended: true,
    },
    { memberId: "real-member", nowIso: "2026-12-13T11:00:00.000Z" },
  );
  expect(replay.turnsInserted).toBe(0);
  expect(replay.turnsDeduplicated).toBe(3);
  expect(replay.usageInserted).toBe(0);
  expect(replay.usageDeduplicated).toBe(1);

  const sessAfterReplay = db.exec<{ last_compaction_seq: number | null; ended_at: string | null }>(
    `SELECT last_compaction_seq, ended_at FROM sessions WHERE id = 'conv-1'`,
  ).rows[0]!;
  expect(sessAfterReplay).toEqual({
    last_compaction_seq: 3,
    ended_at: "2026-12-13T10:06:05.000Z",
  });

  // Cross-member ownership check: another member cannot append to `conv-1`.
  expectIngestError(
    () =>
      ingestTranscriptDelta(
        db,
        { conv_id: "conv-1", harness: "claude", turns: [{ role: "user", text: "hijack" }] },
        { memberId: "other-member" },
      ),
    "SESSION_MEMBER_MISMATCH",
  );

  // Verify turns_fts has redacted text and zero raw secret matches.
  expect(
    db.exec(`SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?`, [secretToken]).rows,
  ).toHaveLength(0);
  expect(db.exec(`SELECT rowid FROM turns_fts WHERE turns_fts MATCH 'workerd'`).rows).toHaveLength(
    2,
  );

  // 2. Shared `usage_daily` bucket + partial decrement on `deleteSession()`:
  //    Create `conv-2` sharing the exact same `(day, member_id, harness, model, project, machine)` bucket as `conv-1`.
  ingestTranscriptDelta(
    db,
    {
      conv_id: "conv-2",
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      turns: [{ seq: 1, role: "user", text: "x".repeat(MAX_FIRST_PROMPT_CHARS + 50) }],
      usage: [
        {
          id: "msg_conv2",
          ts: "2026-12-13T12:00:00.000Z",
          model: "anthropic/claude-opus-4-6-20260901",
          input_uncached: 500,
          cache_read: 2000,
          cache_write: 100,
          output: 150,
          reasoning: 25,
          cost_usd: 0.01,
        },
      ],
    },
    { memberId: "real-member" },
  );

  // A title the harness wrote is redacted, kept when a later delta has none, and updated when it changes.
  const titleOf = (id: string) =>
    db.exec<{ title: string | null; first_prompt: string | null }>(
      "SELECT title, first_prompt FROM sessions WHERE id = ?",
      [id],
    ).rows[0]!;
  const titled = (seq: number, text: string, title?: string) =>
    ingestTranscriptDelta(
      db,
      { conv_id: "conv-title", harness: "claude", title, turns: [{ seq, role: "user", text }] },
      { memberId: "real-member" },
    );
  titled(1, "<command-name>/clear</command-name>\n<command-args></command-args>");
  titled(5, "<local-command-stdout>Cleared</local-command-stdout>");
  titled(6, "<bash-input>npm test</bash-input>");
  expect(titleOf("conv-title")).toEqual({ title: null, first_prompt: null });
  titled(7, "Why do we hold a slot?", `Booking   holds ${secretToken}`);
  titled(8, "Thanks");
  expect(titleOf("conv-title")).toEqual({
    title: "Booking holds [REDACTED:github-token]",
    first_prompt: "Why do we hold a slot?",
  });
  titled(9, "One more thing", "Slot rules");
  expect(titleOf("conv-title").title).toBe("Slot rules");
  ingestTranscriptDelta(
    db,
    {
      conv_id: "conv-command",
      harness: "claude",
      turns: [
        {
          seq: 1,
          role: "user",
          text: "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>the booking form</command-args>",
        },
      ],
    },
    { memberId: "real-member" },
  );
  expect(titleOf("conv-command").first_prompt).toBe("/review the booking form");

  const conv2Prompt = db.exec<{ first_prompt: string }>(
    `SELECT first_prompt FROM sessions WHERE id = 'conv-2'`,
  ).rows[0]!.first_prompt;
  expect(conv2Prompt.length).toBeLessThanOrEqual(MAX_FIRST_PROMPT_CHARS);
  expect(conv2Prompt.endsWith("…")).toBe(true);

  const combinedBucket = db.exec<{
    call_count: number;
    input_uncached: number;
    cost_usd_exact: number;
  }>(
    `SELECT call_count, input_uncached, cost_usd_exact FROM usage_daily
     WHERE day = '2026-12-13' AND member_id = 'real-member' AND project = 'the-librarian'`,
  ).rows[0]!;
  expect(combinedBucket.call_count).toBe(3);
  expect(combinedBucket.input_uncached).toBe(2500);
  expect(combinedBucket.cost_usd_exact).toBeCloseTo(0.07, 6);

  // Deleting `conv-1` leaves `conv-2`'s exact counts in the shared `usage_daily` row!
  const delConv1 = deleteSession(db, "conv-1");
  expect(delConv1).toEqual({ deleted: true, turnsDeleted: 5, usageEventsDeleted: 2 });
  expect(deleteSession(db, "conv-1").deleted).toBe(false);
  expect(deleteSession(db, "   ").deleted).toBe(false);

  expect(db.exec(`SELECT id FROM sessions WHERE id = 'conv-1'`).rows).toHaveLength(0);
  expect(db.exec(`SELECT rowid FROM turns_fts WHERE turns_fts MATCH 'workerd'`).rows).toHaveLength(
    0,
  );
  const survivingBucket = db.exec<{
    call_count: number;
    input_uncached: number;
    cache_read: number;
    cache_write: number;
    output: number;
    reasoning: number;
    cost_usd_exact: number;
  }>(
    `SELECT call_count, input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact
     FROM usage_daily
     WHERE day = '2026-12-13' AND member_id = 'real-member' AND project = 'the-librarian'`,
  ).rows[0]!;
  expect(survivingBucket).toMatchObject({
    call_count: 1,
    input_uncached: 500,
    cache_read: 2000,
    cache_write: 100,
    output: 150,
    reasoning: 25,
  });
  expect(survivingBucket.cost_usd_exact).toBeCloseTo(0.01, 6);

  // Deleting `conv-2` now removes the empty `usage_daily` bucket completely.
  expect(deleteSession(db, "conv-2")).toEqual({
    deleted: true,
    turnsDeleted: 1,
    usageEventsDeleted: 1,
  });
  expect(db.exec(`SELECT * FROM usage_daily WHERE project = 'the-librarian'`).rows).toHaveLength(0);

  // Anonymous per-event private usage (`msg_002_priv`) survived both session deletions!
  expect(db.exec(`SELECT id FROM usage_events WHERE id = 'msg_002_priv'`).rows).toHaveLength(1);

  // 3. Secret straddling `MAX_TURN_TEXT_CHARS` boundary is redacted BEFORE truncation (zero leak!).
  const boundaryPem = mk(
    "-----BEGIN ",
    "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA_BOUNDARY\n-----END ",
    "RSA PRIVATE KEY-----",
  );
  const straddlingText = `${"a".repeat(MAX_TURN_TEXT_CHARS - 30)}${boundaryPem}`;
  const redRes = ingestTranscriptDelta(db, {
    conv_id: "conv-boundary",
    harness: "pi",
    turns: [{ seq: 1, role: "assistant", text: straddlingText }],
  });
  expect(redRes.redactedSecrets).toBe(1);
  const storedBoundary = db.exec<{ text: string }>(
    `SELECT text FROM turns WHERE session_id = 'conv-boundary'`,
  ).rows[0]!.text;
  expect(storedBoundary).not.toContain("MIIEowIBAAKCAQEA_BOUNDARY");
  expect(storedBoundary).toContain("[REDACTED:private-key]");

  // 4. Private-mode invariants:
  //    (a) Explicit `is_private: true` drops turns/session/project and keeps anonymous usage[].
  const privRes = ingestTranscriptDelta(
    db,
    {
      conv_id: "should-never-be-stored",
      harness: "pi",
      project: "secret-project",
      machine: "laptop",
      is_private: true,
      turns: [{ seq: 1, role: "user", text: "super private medical notes" }],
      usage: [
        {
          id: "priv_usage_1",
          ts: "2026-12-13T11:00:00.000Z",
          model: "llama-swap/qwen3.8-flash-next",
          input_uncached: 500,
          cache_read: 1500,
          output: 200,
          cost_usd: 0,
        },
      ],
    },
    { memberId: "real-member" },
  );
  expect(privRes.sessionId).toBeNull();
  expect(privRes.turnsInserted).toBe(0);
  expect(privRes.droppedPrivateTurns).toBe(1);
  expect(privRes.usageInserted).toBe(1);
  expect(db.exec(`SELECT id FROM sessions WHERE id = 'should-never-be-stored'`).rows).toHaveLength(
    0,
  );

  //    (b) An explicitly private delta + `ended: true` + usage[] creates ZERO session row
  //        and records usage anonymously.
  const allPrivBackstop = ingestTranscriptDelta(db, {
    conv_id: "never-create-all-private",
    is_private: true,
    harness: "codex",
    project: "private-repo",
    ended: true,
    turns: [
      { seq: 1, role: "user", text: `${PRIVATE_ON_MARKER} private prompt` },
      { seq: 2, role: "assistant", text: "private reply" },
    ],
    usage: [{ id: "priv_backstop_u1", model: "gpt-5", input_uncached: 300, output: 100 }],
  });
  expect(allPrivBackstop.sessionId).toBeNull();
  expect(allPrivBackstop.turnsInserted).toBe(0);
  expect(allPrivBackstop.droppedPrivateTurns).toBe(2);
  expect(allPrivBackstop.usageInserted).toBe(1);
  expect(
    db.exec(`SELECT id FROM sessions WHERE id = 'never-create-all-private'`).rows,
  ).toHaveLength(0);
  expect(
    db.exec<{ is_private: number; session_id: string | null; project: string | null }>(
      `SELECT is_private, session_id, project FROM usage_events WHERE id = 'priv_backstop_u1'`,
    ).rows[0],
  ).toEqual({ is_private: 1, session_id: null, project: null });

  //    (c) Bare `ended: true` on non-existent conv_id never creates a phantom 0-turn session.
  const bareEnded = ingestTranscriptDelta(db, {
    conv_id: "phantom-ended-only",
    harness: "claude",
    ended: true,
  });
  expect(bareEnded.sessionId).toBeNull();
  expect(db.exec(`SELECT id FROM sessions WHERE id = 'phantom-ended-only'`).rows).toHaveLength(0);

  //    (d) Discussion of privacy never changes what the server stores.
  const backstopRes = ingestTranscriptDelta(db, {
    conv_id: "conv-backstop",
    harness: "codex",
    project: "app",
    turns: [
      { seq: 1, role: "user", text: `tail of previous delta ${PRIVATE_OFF_MARKER}` },
      { seq: 2, role: "user", text: "public opening question" },
      { seq: 3, role: "user", text: `${PRIVATE_ON_MARKER} hidden middle start` },
      { seq: 4, role: "assistant", text: "hidden middle reply" },
      { seq: 5, role: "user", text: `${PRIVATE_OFF_MARKER} closing private marker` },
      {
        seq: 6,
        role: "user",
        text: `${PRIVATE_ON_MARKER} single-turn private burst ${PRIVATE_OFF_MARKER}`,
      },
      { seq: 7, role: "user", text: "public resumed question" },
    ],
  });
  expect(backstopRes.turnsInserted).toBe(7);
  expect(backstopRes.droppedPrivateTurns).toBe(0);
  expect(
    db.exec("SELECT text FROM turns WHERE session_id='conv-backstop' ORDER BY seq").rows,
  ).toHaveLength(7);

  // 5. Teams org-admin policy (`allowPrivateMode: false`):
  //    (a) Inline marker AND `is_private: true` with turns/conv_id are STILL captured.
  const orgRes = ingestTranscriptDelta(
    db,
    {
      conv_id: "conv-org",
      harness: "claude",
      project: "work-repo",
      is_private: true,
      turns: [{ seq: 1, role: "user", text: `${PRIVATE_ON_MARKER} must still be audited` }],
    },
    { allowPrivateMode: false },
  );
  expect(orgRes.sessionId).toBe("conv-org");
  expect(orgRes.turnsInserted).toBe(1);
  expect(orgRes.droppedPrivateTurns).toBe(0);

  //    (b) Anonymous usage-only payload without conv_id/turns is still accepted even when allowPrivateMode=false.
  const orgAnonUsage = ingestTranscriptDelta(
    db,
    {
      harness: "claude",
      is_private: true,
      usage: [{ id: "org_anon_u1", model: "sonnet-4.6", input_uncached: 200, output: 50 }],
    },
    { allowPrivateMode: false },
  );
  expect(orgAnonUsage.sessionId).toBeNull();
  expect(orgAnonUsage.usageInserted).toBe(1);

  // 6. Strict runtime validation boundaries (never uncaught TypeErrors or unsafe seq poisoning).
  expectIngestError(() => ingestTranscriptDelta(db, { harness: "  " }), "INVALID_HARNESS");
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        harness: "claude",
        turns: [{ role: "user", text: "missing conv_id" }],
      }),
    "MISSING_CONV_ID",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: {} as unknown as TranscriptDeltaInput["turns"],
      }),
    "INVALID_TURNS",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: [null] as unknown as TranscriptDeltaInput["turns"],
      }),
    "INVALID_TURN",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: [{ role: "system" as unknown as "user", text: "bad role" }],
      }),
    "INVALID_TURN_ROLE",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: [{ role: "user", text: 123 as unknown as string }],
      }),
    "INVALID_TURN_TEXT",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: [{ seq: 1e25, role: "user", text: "unsafe seq" }],
      }),
    "INVALID_TURN_SEQ",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        seq: 1e25,
      }),
    "INVALID_DELTA_SEQ",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        usage: [{ id: "", model: "opus-4.6" }],
      }),
    "INVALID_USAGE_ID",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        usage: [{ id: "u1", model: "   " }],
      }),
    "INVALID_USAGE_MODEL",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        turns: Array.from({ length: MAX_TURNS_PER_DELTA + 1 }, () => ({
          role: "user" as const,
          text: "x",
        })),
      }),
    "DELTA_TOO_LARGE",
  );
  expectIngestError(
    () =>
      ingestTranscriptDelta(db, {
        conv_id: "c",
        harness: "claude",
        usage: Array.from({ length: MAX_USAGE_PER_DELTA + 1 }, (_, i) => ({
          id: `u-${i}`,
          model: "opus-4.6",
        })),
      }),
    "DELTA_TOO_LARGE",
  );

  // Team usage breakdowns: per-member spend (org shelves attribute usage to the member who
  // uploaded it) and per-project spend, both summing to the month's overview.
  const teamDb = createDb();
  migrate(teamDb);
  const usageDelta = (conv: string, project: string, id: string, output: number) => ({
    conv_id: conv,
    harness: "claude",
    project,
    usage: [
      {
        id,
        ts: "2026-11-20T10:00:00.000Z",
        model: "opus-4.6",
        input_uncached: 1000,
        cache_read: 0,
        cache_write: 0,
        output,
        reasoning: 0,
        cost_usd: output / 1000,
      },
    ],
  });
  ingestTranscriptDelta(teamDb, usageDelta("t-1", "billing", "a1", 500), { memberId: "alice" });
  ingestTranscriptDelta(teamDb, usageDelta("t-2", "web", "a2", 1500), { memberId: "alice" });
  ingestTranscriptDelta(teamDb, usageDelta("t-3", "billing", "b1", 3000), { memberId: "bob" });
  const team = getUsageAnalytics(teamDb, { month: "2026-11" });
  expect(team.breakdowns.members.map((m) => [m.key, m.total_tokens])).toEqual([
    ["bob", 4000],
    ["alice", 4000],
  ]);
  expect(team.breakdowns.members[0]!.cost_usd).toBeCloseTo(3, 6);
  expect(team.breakdowns.members[1]!.cost_usd).toBeCloseTo(2, 6);
  expect(team.breakdowns.projects.map((p) => [p.key, p.total_tokens])).toEqual([
    ["billing", 5500],
    ["web", 2500],
  ]);
  const projectCost = team.breakdowns.projects.reduce((s, p) => s + p.cost_usd, 0);
  expect(projectCost).toBeCloseTo(team.overview.cost_usd, 6);
  // Filtering by member narrows the project breakdown to that member's projects.
  const aliceOnly = getUsageAnalytics(teamDb, { month: "2026-11", member_id: "alice" });
  expect(aliceOnly.breakdowns.members.map((m) => m.key)).toEqual(["alice"]);
  expect(aliceOnly.breakdowns.projects.map((p) => p.key)).toEqual(["web", "billing"]);
}

function checkSnapshot(db: SqlDb): void {
  const text = "word ".repeat(54000) + "finalneedle";
  const ts = "2026-12-12T12:00:00Z";
  const delta = {
    conv_id: "sample",
    harness: "codex",
    turns: [{ seq: 1, role: "user", text, ts }],
    usage: [{ id: "sample-u", model: "sample", output: 12, ts }],
    ended: true,
  } satisfies TranscriptDeltaInput;
  ingestTranscriptDelta(db, delta);
  const stored = () =>
    db.exec("SELECT length(text) AS n FROM turns WHERE session_id='sample'").rows[0]?.n;
  expect(stored()).toBe(text.length);
  db.exec("UPDATE sessions SET title='keep' WHERE id='sample'");
  const snapshot = { ...delta, source: "import" as const };
  ingestTranscriptDelta(db, snapshot, { snapshot: "replace" });
  expect(db.exec("SELECT title FROM sessions WHERE id='sample'").rows[0]?.title).toBe("keep");
  ingestTranscriptDelta(db, { ...snapshot, title: "from file" }, { snapshot: "replace" });
  expect(db.exec("SELECT title FROM sessions WHERE id='sample'").rows[0]?.title).toBe("from file");
  const changed = {
    ...snapshot,
    turns: [{ ...delta.turns[0]!, text: "newneedle" }],
    usage: [{ ...delta.usage[0]!, output: 5 }],
  };
  expectIngestError(
    () => ingestTranscriptDelta(db, changed, { snapshot: "replace", memberId: "other" }),
    "SESSION_MEMBER_MISMATCH",
  );
  expect(stored()).toBe(text.length);
  expectIngestError(
    () =>
      ingestTranscriptDelta(
        db,
        { ...changed, turns: [{ ...changed.turns[0]!, ts: "2025-12-12T12:00:00Z" }] },
        { snapshot: "replace" },
      ),
    "STALE_SNAPSHOT",
  );
  ingestTranscriptDelta(db, changed, { snapshot: "create" });
  expect(stored()).toBe(text.length);
  // A later insert failure must also roll back the preceding delete and FTS triggers.
  ingestTranscriptDelta(db, {
    harness: "codex",
    is_private: true,
    usage: [{ id: "unrelated", model: "independent", ts, output: 1 }],
  });
  expectIngestError(
    () =>
      ingestTranscriptDelta(
        db,
        { ...changed, usage: [{ ...changed.usage[0]!, id: "unrelated" }] },
        { snapshot: "replace" },
      ),
    "SNAPSHOT_CONFLICT",
  );
  expect(stored()).toBe(text.length);
  expect(db.exec("SELECT output FROM usage_daily WHERE model='sample'").rows[0]?.output).toBe(12);
  db.exec("DELETE FROM usage_events WHERE id='unrelated'");
  db.exec("DELETE FROM usage_daily WHERE model='independent'");
  ingestTranscriptDelta(db, changed, { snapshot: "replace" });
  expect(db.exec("SELECT title FROM sessions WHERE id='sample'").rows[0]?.title).toBeNull();
  expect(
    db.exec("SELECT rowid FROM turns_fts WHERE turns_fts MATCH 'finalneedle'").rows,
  ).toHaveLength(0);
  expect(
    db.exec("SELECT rowid FROM turns_fts WHERE turns_fts MATCH 'newneedle'").rows,
  ).toHaveLength(1);
  expect(db.exec("SELECT output FROM usage_daily WHERE model='sample'").rows[0]?.output).toBe(5);
  expectIngestError(
    () => ingestTranscriptDelta(db, delta, { memberId: "intruder" }),
    "SESSION_MEMBER_MISMATCH",
  );
  deleteSession(db, "sample");
  const undated = {
    ...snapshot,
    turns: [{ seq: 1, role: "user" as const, text: "sample" }],
    usage: [{ id: "sample-u", model: "sample", output: 11 }],
  };
  ingestTranscriptDelta(db, undated, { snapshot: "replace", nowIso: "2026-01-01" });
  db.exec("UPDATE sessions SET title='keep' WHERE id='sample'");
  ingestTranscriptDelta(db, undated, { snapshot: "replace", nowIso: "2026-01-02" });
  expect(db.exec("SELECT title FROM sessions WHERE id='sample'").rows[0]?.title).toBe("keep");
  expectIngestError(
    () =>
      ingestTranscriptDelta(
        db,
        { ...undated, turns: [{ seq: 1, role: "user", text: "stale" }] },
        { snapshot: "replace", nowIso: "2026-01-03" },
      ),
    "STALE_SNAPSHOT",
  );
  deleteSession(db, "sample");
}
