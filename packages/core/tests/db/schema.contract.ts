import { expect } from "vitest";
import {
  getSchemaVersion,
  LATEST_SCHEMA_VERSION,
  migrate,
  MIGRATIONS,
  type Migration,
} from "../../src/db/migrate.js";
import type { SqlDb } from "../../src/db/types.js";

/**
 * Shared behavioural contract suite for `@the-librarian/core` schema & migrations.
 * Runs identically against real Node `node:sqlite` AND real Cloudflare `workerd` DO SQLite.
 */
export function runSchemaContract(db: SqlDb): void {
  // 1. Fresh DB reads version 0 WITHOUT mutating sqlite_master, migrates cleanly, and is idempotent.
  expect(getSchemaVersion(db)).toBe(0);
  expect(
    db.queryReadOnly<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
    ).rows,
  ).toEqual([]);

  const first = migrate(db, { now: () => "2026-12-13T18:00:00.000Z" });
  expect(first).toBe(LATEST_SCHEMA_VERSION);
  expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);

  const second = migrate(db, { now: () => "2026-12-13T18:05:00.000Z" });
  expect(second).toBe(LATEST_SCHEMA_VERSION);
  const { rows: migRows } = db.queryReadOnly<{ version: number; applied_at: string }>(
    "SELECT version, applied_at FROM schema_migrations ORDER BY version",
  );
  expect(migRows).toEqual(
    MIGRATIONS.map((_, i) => ({ version: i + 1, applied_at: "2026-12-13T18:00:00.000Z" })),
  );

  // 2. All 7 spec §4 tables and all 12 indexes exist.
  const { rows: tables } = db.queryReadOnly<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
  );
  const tableNames = tables.map((r) => r.name);
  for (const required of [
    "meta",
    "sessions",
    "turns",
    "turns_fts",
    "usage_events",
    "usage_daily",
    "mcp_events",
    "schema_migrations",
  ]) {
    expect(tableNames, `expected table ${required}`).toContain(required);
  }

  const { rows: indexes } = db.queryReadOnly<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name",
  );
  const indexNames = indexes.map((r) => r.name);
  for (const requiredIndex of [
    "sessions_time",
    "sessions_project",
    "sessions_harness",
    "sessions_member",
    "turns_session",
    "turns_ts",
    "usage_session",
    "usage_month",
    "usage_day",
    "usage_daily_month",
    "mcp_events_month",
    "mcp_events_day",
  ]) {
    expect(indexNames, `expected index ${requiredIndex}`).toContain(requiredIndex);
  }

  // 3. Insert session + turns -> turns_fts triggers index text (porter stemming + diacritics)
  //    and unique (session_id, seq) rejects duplicates.
  const insertSess = db.exec(
    `INSERT INTO sessions (id, member_id, harness, project, machine, started_at, first_prompt, title, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "sess-1",
      null,
      "claude",
      "the-librarian",
      "workstation",
      "2026-12-13T10:00:00.000Z",
      "Fix FTS5 indexing",
      "FTS5 indexing fix",
      "Updated triggers to keep turns_fts synced.",
    ],
  );
  expect(insertSess.rowsWritten).toBeGreaterThanOrEqual(1);

  db.exec(
    `INSERT INTO turns (session_id, seq, role, ts, text, tool_name, tool_ok)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "sess-1",
      1,
      "user",
      "2026-12-13T10:00:01.000Z",
      "Investigating café résumé tokenization failure",
      null,
      null,
    ],
  );
  db.exec(
    `INSERT INTO turns (session_id, seq, role, ts, text, tool_name, tool_ok)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "sess-1",
      2,
      "tool",
      "2026-12-13T10:00:02.000Z",
      "bash(pnpm test) -> exit 1: ECONNREFUSED",
      "bash",
      0,
    ],
  );

  // Duplicate (session_id, seq) is rejected by unique turns_session index.
  expect(() =>
    db.exec(`INSERT INTO turns (session_id, seq, role, ts, text) VALUES (?, ?, ?, ?, ?)`, [
      "sess-1",
      1,
      "user",
      "2026-12-13T10:00:03.000Z",
      "duplicate seq",
    ]),
  ).toThrow(/unique/i);

  // Porter stemmer ("investigate" matches "Investigating") + diacritics ("cafe resume" matches "café résumé").
  const ftsHit = db.queryReadOnly<{ seq: number; role: string }>(
    `SELECT t.seq, t.role
     FROM turns_fts f
     JOIN turns t ON t.id = f.rowid
     WHERE turns_fts MATCH ?
     ORDER BY t.seq`,
    ["investigate cafe resume"],
  );
  expect(ftsHit.rows).toEqual([{ seq: 1, role: "user" }]);
  expect(ftsHit.rowsRead).toBeGreaterThanOrEqual(1);

  // UPDATE trigger refreshes turns_fts.
  db.exec("UPDATE turns SET text = ? WHERE session_id = ? AND seq = ?", [
    "Resolved tokenization bug cleanly",
    "sess-1",
    1,
  ]);
  expect(
    db.queryReadOnly("SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?", ["cafe"]).rows,
  ).toEqual([]);
  expect(
    db.queryReadOnly("SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?", ["resolve"]).rows,
  ).toHaveLength(1);

  // 4. usage_events supports both session-bound and anonymous private-mode (session_id=NULL) rows,
  //    and usage_daily composite PK accumulates atomically across conflicting inserts.
  db.exec(
    `INSERT INTO usage_events (id, session_id, is_private, ts, day, month, harness, model_raw, model, project, machine, input_uncached, cache_read, cache_write, output, reasoning, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "u-1",
      "sess-1",
      0,
      "2026-12-13T10:00:03.000Z",
      "2026-12-13",
      "2026-12",
      "claude",
      "claude-opus-4-6-20260901",
      "opus-4.6",
      "the-librarian",
      "workstation",
      1200,
      8000,
      400,
      350,
      0,
      0.042,
    ],
  );
  db.exec(
    `INSERT INTO usage_events (id, session_id, is_private, ts, day, month, harness, model_raw, model, project, machine, input_uncached, cache_read, cache_write, output, reasoning, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "u-priv-1",
      null,
      1,
      "2026-12-13T10:05:00.000Z",
      "2026-12-13",
      "2026-12",
      "claude",
      "claude-opus-4-6-20260901",
      "opus-4.6",
      null,
      "workstation",
      500,
      2000,
      0,
      150,
      0,
      0.015,
    ],
  );

  // Storage-layer privacy invariant: private-mode usage_events must never store session_id or project.
  expect(() =>
    db.exec(
      `INSERT INTO usage_events (id, session_id, is_private, ts, day, month, harness, model_raw, model, project)
       VALUES ('u-priv-bad', NULL, 1, '2026-12-13T10:06:00.000Z', '2026-12-13', '2026-12', 'claude', 'opus', 'opus', 'leaked-project')`,
    ),
  ).toThrow(/constraint/i);

  const upsertDailySql = `INSERT INTO usage_daily (day, month, member_id, harness, model, project, machine, call_count, input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact)
    VALUES (?, ?, '', ?, ?, ?, ?, 1, ?, ?, ?, ?, 0, ?)
    ON CONFLICT (day, member_id, harness, model, project, machine)
    DO UPDATE SET
      call_count = call_count + excluded.call_count,
      input_uncached = input_uncached + excluded.input_uncached,
      cache_read = cache_read + excluded.cache_read,
      cache_write = cache_write + excluded.cache_write,
      output = output + excluded.output,
      cost_usd_exact = cost_usd_exact + excluded.cost_usd_exact`;
  db.exec(upsertDailySql, [
    "2026-12-13",
    "2026-12",
    "claude",
    "opus-4.6",
    "the-librarian",
    "workstation",
    1200,
    8000,
    400,
    350,
    0.042,
  ]);
  db.exec(upsertDailySql, [
    "2026-12-13",
    "2026-12",
    "claude",
    "opus-4.6",
    "the-librarian",
    "workstation",
    300,
    1000,
    0,
    150,
    0.018,
  ]);
  expect(
    db.queryReadOnly<{
      call_count: number;
      input_uncached: number;
      cache_read: number;
      output: number;
    }>("SELECT call_count, input_uncached, cache_read, output FROM usage_daily").rows,
  ).toEqual([{ call_count: 2, input_uncached: 1500, cache_read: 9000, output: 500 }]);

  // 5. Hard deleting a session cascades to turns, turns_fts (both turns), and session-bound usage_events,
  //    while leaving anonymous private-mode usage_events untouched.
  db.exec("DELETE FROM sessions WHERE id = ?", ["sess-1"]);
  expect(db.queryReadOnly("SELECT id FROM turns").rows).toEqual([]);
  expect(
    db.queryReadOnly("SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?", ["resolve"]).rows,
  ).toEqual([]);
  expect(
    db.queryReadOnly("SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?", ["ECONNREFUSED"]).rows,
  ).toEqual([]);
  expect(
    db.queryReadOnly<{ id: string; is_private: number }>("SELECT id, is_private FROM usage_events")
      .rows,
  ).toEqual([{ id: "u-priv-1", is_private: 1 }]);

  // 6. mcp_events inserts and queries cleanly.
  db.exec(
    `INSERT INTO mcp_events (ts, day, month, harness, model, tool, mode, ok, rows_returned, rows_read, duration_ms, consecutive_search)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "2026-12-13T10:10:00.000Z",
      "2026-12-13",
      "2026-12",
      "pi",
      "qwen3.8-flash-next",
      "search_sessions",
      "fts",
      1,
      5,
      12,
      4,
      1,
    ],
  );
  expect(
    db.queryReadOnly<{ tool: string; rows_read: number }>("SELECT tool, rows_read FROM mcp_events")
      .rows,
  ).toEqual([{ tool: "search_sessions", rows_read: 12 }]);

  // 7. Failed migration rolls back partial DDL/DML and leaves schema_migrations at v1.
  const failingMigrations: readonly Migration[] = [
    ...MIGRATIONS,
    (txDb) => {
      txDb.exec("INSERT INTO meta (key, value) VALUES (?, ?)", ["partial_v2", "must_rollback"]);
      throw new Error("simulated migration failure");
    },
  ];
  expect(() => migrate(db, { migrations: failingMigrations })).toThrow(
    "simulated migration failure",
  );
  expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION);
  expect(db.queryReadOnly("SELECT value FROM meta WHERE key = ?", ["partial_v2"]).rows).toEqual([]);

  // 8. Incremental v1 -> v2 function migration succeeds and advances schema_migrations to 2.
  const v2Migrations: readonly Migration[] = [
    ...MIGRATIONS,
    (txDb) => {
      txDb.exec("INSERT INTO meta (key, value) VALUES (?, ?)", ["v2_repair", "applied"]);
    },
  ];
  expect(migrate(db, { migrations: v2Migrations, now: () => "2026-12-13T18:10:00.000Z" })).toBe(
    LATEST_SCHEMA_VERSION + 1,
  );
  expect(getSchemaVersion(db)).toBe(LATEST_SCHEMA_VERSION + 1);
  expect(
    db.queryReadOnly<{ value: string }>("SELECT value FROM meta WHERE key = ?", ["v2_repair"]).rows,
  ).toEqual([{ value: "applied" }]);

  // 9. Opening a v2 DB with an older v1 migration list throws an incompatible-version error.
  expect(() => migrate(db, { migrations: MIGRATIONS })).toThrow(
    /schema version \d+ is newer than supported version \d+/i,
  );
}
