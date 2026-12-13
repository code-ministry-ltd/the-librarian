import { expect } from "vitest";
import { migrate } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import {
  executeGuardedSql,
  HourlyRowsReadBudget,
  MAX_SQL_OUTPUT_BYTES,
  MAX_SQL_ROWS,
  SqlGuardError,
} from "../src/sql-guard.js";

function expectGuardError(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SqlGuardError);
    expect((err as SqlGuardError).code).toBe(expectedCode);
    return;
  }
  expect.unreachable(`Expected SqlGuardError(${expectedCode}), but query succeeded`);
}

function seedGuardFixtures(db: SqlDb): void {
  migrate(db);
  db.transaction(() => {
    // Seed 230 sessions to verify LIMIT 200 enforcement + truncation detection.
    for (let i = 1; i <= 230; i++) {
      const id = `sess-${String(i).padStart(3, "0")}`;
      const ts = `2026-12-${String(((i - 1) % 28) + 1).padStart(2, "0")}T10:00:00.000Z`;
      db.exec(
        `INSERT INTO sessions (id, harness, project, started_at, ended_at, turn_count, first_prompt)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          i % 2 === 0 ? "claude" : "pi",
          i % 3 === 0 ? "the-librarian" : "other-app",
          ts,
          ts,
          2,
          `prompt ${i}`,
        ],
      );
    }

    // Seed a meta row so scope-leak / comma-join tests prove `meta` is genuinely inaccessible.
    db.exec(`INSERT INTO meta (key, value) VALUES ('internal_test_key', 'must_not_leak')`);

    // Seed indexed turns for sess-001 and sess-002.
    db.exec(
      `INSERT INTO turns (session_id, seq, role, ts, text) VALUES
       ('sess-001', 1, 'user', '2026-12-01T10:01:00.000Z', 'How does SQLite FTS5 indexing work?'),
       ('sess-001', 2, 'assistant', '2026-12-01T10:01:05.000Z', 'FTS5 maintains an inverted index synced by triggers.'),
       ('sess-002', 1, 'user', '2026-12-02T10:01:00.000Z', 'Fix the Cloudflare workerd deployment.')`,
    );

    // Seed 5 large turns (20 KB each) in sess-003 to test the 64 KiB output byte cap,
    // plus one single 90 KB surrogate-pair emoji turn in sess-004 to test single-row UTF-8 shrinking.
    const twentyKb = "x".repeat(20_000);
    for (let seq = 1; seq <= 5; seq++) {
      db.exec(
        `INSERT INTO turns (session_id, seq, role, ts, text) VALUES (?, ?, 'assistant', '2026-12-03T10:01:00.000Z', ?)`,
        ["sess-003", seq, `chunk-${seq}:${twentyKb}`],
      );
    }
    db.exec(
      `INSERT INTO turns (session_id, seq, role, ts, text) VALUES ('sess-004', 1, 'assistant', '2026-12-04T10:01:00.000Z', ?)`,
      ["📚".repeat(25_000)],
    );
  });
}

/**
 * Shared real-SQLite functional & adversarial contract for `executeGuardedSql`.
 * Executed on BOTH Node 24 (`node:sqlite` with `readOnly: true`) and Cloudflare `workerd` DO SQLite.
 */
export function runSqlGuardContract(createDb: () => SqlDb): void {
  const db = createDb();
  seedGuardFixtures(db);

  // 1. Legitimate queries execute cleanly across indexed turns, FTS5 MATCH, CTEs, scalar replace(), UNION ALL, and empty results.
  const indexedTurns = executeGuardedSql(
    db,
    "SELECT session_id, seq, role, text FROM turns WHERE session_id = 'sess-001' ORDER BY seq",
  );
  expect(indexedTurns.rowCount).toBe(2);
  expect(indexedTurns.truncated).toBe(false);
  expect(indexedTurns.rows[0]?.seq).toBe(1);

  const emptyRes = executeGuardedSql(db, "SELECT id FROM sessions WHERE id = 'does-not-exist'");
  expect(emptyRes.rowCount).toBe(0);
  expect(emptyRes.columns).toEqual([]);
  expect(emptyRes.truncated).toBe(false);

  const ftsJoin = executeGuardedSql(
    db,
    "SELECT t.session_id, t.seq, t.text FROM turns_fts JOIN turns t ON t.id = turns_fts.rowid WHERE turns_fts MATCH 'inverted'",
  );
  expect(ftsJoin.rowCount).toBe(1);
  expect(ftsJoin.rows[0]?.session_id).toBe("sess-001");

  const withCte = executeGuardedSql(
    db,
    "WITH grouped AS (SELECT harness, count(*) AS cnt FROM sessions GROUP BY harness) SELECT harness, cnt FROM grouped ORDER BY harness;",
  );
  expect(withCte.rowCount).toBe(2);
  expect(withCte.rows.map((r) => r.harness)).toEqual(["claude", "pi"]);

  const withReplaceAndComment = executeGuardedSql(
    db,
    "SELECT id, replace(project, '-', '_') AS proj FROM sessions WHERE project LIKE '%librarian%' ORDER BY id LIMIT 3; -- trailing comment",
  );
  expect(withReplaceAndComment.rowCount).toBe(3);
  expect(withReplaceAndComment.rows[0]?.proj).toBe("the_librarian");

  const unionAll = executeGuardedSql(
    db,
    "SELECT id FROM sessions WHERE id = 'sess-001' UNION ALL SELECT id FROM sessions WHERE id = 'sess-002'",
  );
  expect(unionAll.rowCount).toBe(2);

  // Valid parenthesized JOIN ON predicate and indexed correlated subquery both succeed.
  const parenJoin = executeGuardedSql(
    db,
    "SELECT s.id, t.seq FROM sessions s JOIN turns t ON (s.id = t.session_id) WHERE s.id = 'sess-001' ORDER BY t.seq",
  );
  expect(parenJoin.rowCount).toBe(2);

  const indexedCorrelated = executeGuardedSql(
    db,
    "SELECT s.id, (SELECT count(*) FROM turns t WHERE t.session_id = s.id) AS tc FROM sessions s WHERE s.id = 'sess-001'",
  );
  expect(indexedCorrelated.rowCount).toBe(1);
  expect(indexedCorrelated.rows[0]?.tc).toBe(2);

  // Legitimate named WINDOW clause succeeds while OFFSET/WINDOW alias escapes fail below.
  const windowQuery = executeGuardedSql(
    db,
    "SELECT id, count(*) OVER w AS harness_total FROM sessions WINDOW w AS (PARTITION BY harness) ORDER BY id LIMIT 3",
  );
  expect(windowQuery.rowCount).toBe(3);
  expect(windowQuery.rows[0]?.harness_total).toBe(115);

  // 2. Adversarial SQLite bypasses rejected against the REAL SQLite planner & validator.
  expectGuardError(() => executeGuardedSql(db, "SELECT * FROM turns"), "SQL_FULL_TABLE_SCAN");
  expectGuardError(
    () => executeGuardedSql(db, "SELECT * FROM turns WHERE text LIKE '%FTS5%'"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT t.id FROM turns AS t WHERE t.role = 'user'"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () => executeGuardedSql(db, "WITH all_t AS (SELECT * FROM turns) SELECT * FROM all_t"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT * FROM turns NOT INDEXED WHERE session_id = 'sess-001'"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT id FROM sessions NOT INDEXED"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(() => executeGuardedSql(db, "SELECT * FROM turns_fts"), "SQL_FULL_TABLE_SCAN");
  expectGuardError(
    () => executeGuardedSql(db, "SELECT * FROM turns_fts ORDER BY rowid DESC"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT * FROM turns_fts ORDER BY rowid ASC"),
    "SQL_FULL_TABLE_SCAN",
  );
  expectGuardError(
    () =>
      executeGuardedSql(db, "SELECT count(*) FROM sessions s1 JOIN sessions s2 ON s1.id != s2.id"),
    "SQL_CARTESIAN_JOIN",
  );
  // Implicit recursive CTE (without RECURSIVE keyword)
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "WITH cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 5) SELECT x FROM cnt",
      ),
    "SQL_FORBIDDEN_TABLE",
  );
  // CTE scope leak targeting `meta` / `sqlite_master`
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT key, value FROM meta WHERE EXISTS (WITH meta AS (SELECT 1) SELECT 1)",
      ),
    "SQL_FORBIDDEN_TABLE",
  );
  // Post-JOIN comma join targeting `meta` or `turns`
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT m.key, m.value FROM sessions s JOIN sessions s2 ON s.id = s2.id, meta m WHERE s.id = 'sess-001'",
      ),
    "SQL_CARTESIAN_JOIN",
  );
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT m.key, m.value FROM sessions s JOIN sessions s2 USING (id), meta m WHERE s.id = 'sess-001'",
      ),
    "SQL_CARTESIAN_JOIN",
  );
  // Spoofed whitespace alias & CTE name spoofing trying to trick EXPLAIN parser
  expectGuardError(
    () => executeGuardedSql(db, 'SELECT * FROM turns AS "t USING INDEX fake"'),
    "SQL_SYNTAX",
  );
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        'WITH "x VIRTUAL TABLE INDEX 0:=" AS MATERIALIZED (SELECT id FROM sessions), "y VIRTUAL TABLE INDEX 0:=" AS MATERIALIZED (SELECT id FROM sessions) SELECT count(*) FROM "x VIRTUAL TABLE INDEX 0:=" JOIN "y VIRTUAL TABLE INDEX 0:=" ON "x VIRTUAL TABLE INDEX 0:=".id != "y VIRTUAL TABLE INDEX 0:=".id',
      ),
    "SQL_SYNTAX",
  );
  // OFFSET / WINDOW alias escapes from FROM clause
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT m.key, m.value FROM sessions OFFSET, meta m WHERE m.key = 'internal_test_key'",
      ),
    "SQL_SYNTAX",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT * FROM turns OFFSET WHERE OFFSET.text LIKE '%FTS5%'"),
    "SQL_SYNTAX",
  );
  expectGuardError(() => executeGuardedSql(db, "SELECT * FROM turns_fts WINDOW"), "SQL_SYNTAX");
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT m.key FROM sessions s JOIN sessions AS offset ON s.id = offset.id, meta m",
      ),
    "SQL_SYNTAX",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT m.key FROM (SELECT id FROM sessions) WINDOW, meta m"),
    "SQL_SYNTAX",
  );
  // LIKE / GLOB COLLATE + concatenation chaining bypass
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        `SELECT id FROM sessions WHERE project LIKE '${"a".repeat(30)}' COLLATE BINARY || '${"b".repeat(30)}'`,
      ),
    "SQL_LIKE_TOO_LONG",
  );
  // OOM scalar functions
  expectGuardError(
    () => executeGuardedSql(db, "SELECT length(printf('%100000c', 'a'))"),
    "SQL_FORBIDDEN_FUNCTION",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT length(format('%100000c', 'a'))"),
    "SQL_FORBIDDEN_FUNCTION",
  );
  // SQLite bare `IN table_name` bypasses
  expectGuardError(
    () => executeGuardedSql(db, "SELECT ('internal_test_key', 'must_not_leak') IN meta AS leaked"),
    "SQL_FORBIDDEN_TABLE",
  );
  expectGuardError(
    () => executeGuardedSql(db, "SELECT 'inverted' IN turns_fts AS leaked"),
    "SQL_FORBIDDEN_TABLE",
  );
  // Nested shadowed implicit recursive CTE
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "WITH c(x) AS (SELECT 1) SELECT * FROM (WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c)",
      ),
    "SQL_FORBIDDEN_TABLE",
  );
  // Transient AUTOMATIC index build over unindexed `turns.role`
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT s.id, t.text FROM sessions s JOIN turns t ON t.role = 'user' WHERE s.id = 'sess-001'",
      ),
    "SQL_FULL_TABLE_SCAN",
  );
  // Multi-row FTS5 Cartesian joins (`turns_fts JOIN turns_fts` and `turns_fts JOIN sessions`)
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT f1.rowid, f2.rowid FROM turns_fts f1 JOIN turns_fts f2 ON f1.rowid != f2.rowid WHERE f1.text MATCH 'index' AND f2.text MATCH 'index'",
      ),
    "SQL_CARTESIAN_JOIN",
  );
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT f.rowid, s.id FROM turns_fts f JOIN sessions s ON f.rowid != 0 WHERE f.text MATCH 'index'",
      ),
    "SQL_CARTESIAN_JOIN",
  );
  // Correlated subquery full-table scan O(N^2)
  expectGuardError(
    () =>
      executeGuardedSql(
        db,
        "SELECT s1.id, (SELECT count(*) FROM sessions s2 WHERE s2.id != s1.id) AS c FROM sessions s1",
      ),
    "SQL_CARTESIAN_JOIN",
  );

  // 3. LIMIT 200 enforcement (unbounded, >200, negative LIMIT -1, and NaN/float options clamped cleanly).
  for (const sql of [
    "SELECT id FROM sessions ORDER BY id",
    "SELECT id FROM sessions ORDER BY id LIMIT 500",
    "SELECT id FROM sessions ORDER BY id LIMIT -1",
  ]) {
    const res = executeGuardedSql(db, sql);
    expect(res.rowCount).toBe(MAX_SQL_ROWS);
    expect(res.truncated).toBe(true);
    expect(res.truncationReason).toBe("row_cap");
  }
  const nanOptRes = executeGuardedSql(db, "SELECT id FROM sessions ORDER BY id", {
    maxRows: Number.NaN,
    maxOutputBytes: Number.NaN,
  });
  expect(nanOptRes.rowCount).toBe(MAX_SQL_ROWS);
  const floatOptRes = executeGuardedSql(db, "SELECT id FROM sessions ORDER BY id", {
    maxRows: 3.9,
  });
  expect(floatOptRes.rowCount).toBe(3);

  // 4. 64 KiB output byte cap (multi-row and single oversized 100 KB emoji row without broken surrogates).
  const byteCapped = executeGuardedSql(
    db,
    "SELECT seq, text FROM turns WHERE session_id = 'sess-003' ORDER BY seq",
  );
  expect(byteCapped.truncated).toBe(true);
  expect(byteCapped.truncationReason).toBe("byte_cap");
  expect(byteCapped.rowCount).toBeGreaterThan(0);
  expect(byteCapped.rowCount).toBeLessThan(5);
  expect(byteCapped.outputBytes).toBeLessThanOrEqual(MAX_SQL_OUTPUT_BYTES);
  expect(new TextEncoder().encode(JSON.stringify(byteCapped.rows)).byteLength).toBeLessThanOrEqual(
    MAX_SQL_OUTPUT_BYTES,
  );

  const singleGiant = executeGuardedSql(
    db,
    "SELECT seq, text FROM turns WHERE session_id = 'sess-004'",
  );
  expect(singleGiant.truncated).toBe(true);
  expect(singleGiant.truncationReason).toBe("byte_cap");
  expect(singleGiant.rowCount).toBe(1);
  expect(singleGiant.outputBytes).toBeLessThanOrEqual(MAX_SQL_OUTPUT_BYTES);
  const truncatedText = String(singleGiant.rows[0]?.text);
  expect(truncatedText).toContain("…[truncated]");
  // Must not leave an unpaired UTF-16 surrogate before the truncation marker.
  expect(truncatedText.isWellFormed()).toBe(true);

  // Oversized BLOB row preserves sibling scalar columns and metadata.
  const giantBlob = executeGuardedSql(
    db,
    "SELECT seq, CAST(text AS BLOB) AS raw_blob FROM turns WHERE session_id = 'sess-004'",
  );
  expect(giantBlob.truncated).toBe(true);
  expect(giantBlob.truncationReason).toBe("byte_cap");
  expect(giantBlob.columns).toEqual(["seq", "raw_blob"]);
  expect(giantBlob.rows[0]?.seq).toBe(1);
  expect(String(giantBlob.rows[0]?.raw_blob)).toContain("truncated");

  // 5. Per-user hourly rowsRead budget blocks further queries until next UTC hour.
  const budget = new HourlyRowsReadBudget(50);
  const t0 = Date.UTC(2026, 11, 13, 14, 0, 0);
  const firstRun = executeGuardedSql(db, "SELECT id FROM sessions LIMIT 60", {
    budget,
    budgetKey: "user-1",
    nowMs: t0,
  });
  expect(firstRun.rowsRead).toBeGreaterThanOrEqual(60);
  expectGuardError(
    () =>
      executeGuardedSql(db, "SELECT id FROM sessions LIMIT 1", {
        budget,
        budgetKey: "user-1",
        nowMs: t0 + 1000,
      }),
    "ROW_BUDGET",
  );
  const nextHourRun = executeGuardedSql(db, "SELECT id FROM sessions LIMIT 1", {
    budget,
    budgetKey: "user-1",
    nowMs: t0 + 3_600_000,
  });
  expect(nextHourRun.rowCount).toBe(1);

  // 6. Invalid column/table syntax errors surface cleanly as SQL_EXECUTION_ERROR.
  expectGuardError(
    () => executeGuardedSql(db, "SELECT nonexistent_column FROM sessions"),
    "SQL_EXECUTION_ERROR",
  );

  // 7. Database integrity check: zero mutations occurred across all 230 sessions.
  const countCheck = executeGuardedSql(db, "SELECT count(*) AS total FROM sessions");
  expect(countCheck.rows[0]?.total).toBe(230);
}
