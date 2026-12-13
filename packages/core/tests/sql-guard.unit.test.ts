import { describe, expect, it } from "vitest";
import {
  assertSafeQueryPlan,
  HourlyRowsReadBudget,
  MAX_LIKE_PATTERN_BYTES,
  MAX_SQL_LENGTH_BYTES,
  SqlGuardError,
  validateReadOnlySql,
} from "../src/sql-guard.js";

function captureGuardCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof SqlGuardError) return err.code;
    throw err;
  }
  return "NO_ERROR";
}

function expectGuardCode(fn: () => unknown, expectedCode: string): void {
  expect(captureGuardCode(fn)).toBe(expectedCode);
}

describe("validateReadOnlySql & HourlyRowsReadBudget", () => {
  it("accepts clean SELECT, non-recursive WITH (including chained CTEs), scalar replace(), FTS5 MATCH, comments, and single trailing semicolon", () => {
    const simple = validateReadOnlySql(
      "SELECT id, harness FROM sessions ORDER BY started_at DESC;",
    );
    expect(simple.normalizedSql).not.toContain(";");

    const commented = validateReadOnlySql(`
      -- leading comment
      WITH recent AS (
        SELECT id, replace(project, '/', '-') AS proj FROM sessions /* inline */
      ),
      summary AS (
        SELECT proj, count(*) AS total FROM recent GROUP BY proj
      )
      SELECT s.proj, s.total FROM summary s ORDER BY s.total DESC; -- trailing comment
    `);
    expect(commented.normalizedSql).not.toContain("--");
    expect(commented.normalizedSql).not.toContain(";");

    expect(() =>
      validateReadOnlySql(
        "SELECT t.id, t.text FROM turns_fts f JOIN turns AS t ON t.id = f.rowid WHERE turns_fts MATCH 'sqlite'",
      ),
    ).not.toThrow();

    // Parenthesized, function-wrapped JOIN ON predicates, and real WINDOW clauses are accepted.
    expect(() =>
      validateReadOnlySql(
        "SELECT s.id, t.seq FROM sessions s JOIN turns t ON (s.id = t.session_id) WHERE s.id = 's1'",
      ),
    ).not.toThrow();
    expect(() =>
      validateReadOnlySql(
        "SELECT s.id, t.seq FROM sessions s JOIN turns t ON lower(s.id) = lower(t.session_id) WHERE s.id = 's1'",
      ),
    ).not.toThrow();
    expect(() =>
      validateReadOnlySql(
        "SELECT id, count(*) OVER w AS c FROM sessions WINDOW w AS (PARTITION BY harness) LIMIT 3",
      ),
    ).not.toThrow();

    // 50-byte ASCII LIKE literal passes.
    expect(() =>
      validateReadOnlySql(`SELECT id FROM sessions WHERE project LIKE '${"a".repeat(50)}'`),
    ).not.toThrow();
  });

  it("blocks writes, DDL, PRAGMA, ATTACH, multi-statement, explicit & implicit recursive CTEs, CTE scope leaks, forbidden tables/functions, spoofed aliases, Cartesian joins, and >50-byte LIKE/GLOB", () => {
    // Empty / too long / syntax
    expect(captureGuardCode(() => validateReadOnlySql("   -- only comment\n"))).toBe("SQL_EMPTY");
    expectGuardCode(
      () => validateReadOnlySql(`SELECT '${"a".repeat(MAX_SQL_LENGTH_BYTES)}'`),
      "SQL_TOO_LONG",
    );
    expectGuardCode(
      () => validateReadOnlySql("SELECT * FROM sessions /* unterminated"),
      "SQL_SYNTAX",
    );
    expectGuardCode(() => validateReadOnlySql("SELECT 'unterminated"), "SQL_SYNTAX");

    // Multi-statement
    expectGuardCode(
      () => validateReadOnlySql("SELECT * FROM sessions; DROP TABLE sessions"),
      "SQL_MULTI_STATEMENT",
    );
    expectGuardCode(() => validateReadOnlySql("SELECT 1; SELECT 2"), "SQL_MULTI_STATEMENT");

    // Non-SELECT & write/admin keywords
    for (const bad of [
      "DROP TABLE sessions",
      "DELETE FROM sessions",
      "INSERT INTO sessions(id, harness, started_at) VALUES ('x','pi','t')",
      "UPDATE sessions SET title = 'hacked'",
      "REPLACE INTO sessions(id) VALUES ('x')",
      "CREATE TABLE evil (x INT)",
      "ALTER TABLE sessions ADD COLUMN evil TEXT",
      "PRAGMA table_info(sessions)",
      "ATTACH DATABASE ':memory:' AS evil",
      "DETACH DATABASE main",
      "VACUUM",
      "REINDEX",
      "EXPLAIN SELECT * FROM sessions",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_NOT_SELECT");
    }

    // Embedded write / admin keywords inside WITH or subqueries
    expectGuardCode(
      () => validateReadOnlySql("WITH x AS (SELECT 1) DELETE FROM sessions"),
      "SQL_FORBIDDEN_KEYWORD",
    );
    expectGuardCode(
      () =>
        validateReadOnlySql("SELECT * FROM sessions WHERE id IN (INSERT INTO turns VALUES (1))"),
      "SQL_FORBIDDEN_KEYWORD",
    );

    // Explicit, implicit (keyword-free), and nested shadowed recursive CTEs
    expectGuardCode(
      () =>
        validateReadOnlySql(
          "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT x FROM cnt",
        ),
      "SQL_RECURSIVE_CTE",
    );
    expectGuardCode(
      () =>
        validateReadOnlySql(
          "WITH cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 5) SELECT x FROM cnt",
        ),
      "SQL_FORBIDDEN_TABLE",
    );
    expectGuardCode(
      () =>
        validateReadOnlySql(
          "WITH c(x) AS (SELECT 1) SELECT * FROM (WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 5) SELECT x FROM c)",
        ),
      "SQL_FORBIDDEN_TABLE",
    );

    // SQLite bare `expr [NOT] IN table_name` / `IN tvf(...)` shorthand
    for (const bad of [
      "SELECT ('secret_key', 'secret_val') IN meta AS leaked",
      "SELECT (0, 'key', 'TEXT', 0, NULL, 1) IN pragma_table_info('meta') AS leaked",
      "SELECT 'needle' IN turns_fts AS leaked",
      "SELECT 's1' NOT IN sessions AS leaked",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_FORBIDDEN_TABLE");
    }

    // CTE scope-leak attempts (inner CTE must NEVER whitelist forbidden tables outside its block)
    for (const bad of [
      "SELECT key, value FROM meta WHERE EXISTS (WITH meta AS (SELECT 1) SELECT 1)",
      "SELECT name FROM sqlite_master WHERE EXISTS (WITH sqlite_master AS (SELECT 1) SELECT 1)",
      "SELECT * FROM pragma_database_list WHERE EXISTS (WITH pragma_database_list AS (SELECT 1) SELECT 1)",
      "SELECT a.id FROM (WITH scoped_cte AS (SELECT id FROM sessions) SELECT id FROM scoped_cte) a JOIN scoped_cte b ON a.id = b.id",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_FORBIDDEN_TABLE");
    }

    // Forbidden tables, schema-qualified refs, pragma_*/table-valued functions
    for (const bad of [
      "SELECT * FROM meta",
      "SELECT * FROM schema_migrations",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM sqlite_schema",
      "SELECT * FROM turns_fts_data",
      "SELECT * FROM main.sessions",
      "SELECT * FROM pragma_table_info('sessions')",
      "SELECT * FROM pragma_database_list",
      "SELECT * FROM generate_series(1, 1000000)",
      "SELECT * FROM json_each('[1,2,3]')",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_FORBIDDEN_TABLE");
    }

    // Forbidden scalar DoS / extension / sqlite_* internal functions
    for (const bad of [
      "SELECT zeroblob(100000000)",
      "SELECT randomblob(100000000)",
      "SELECT printf('%500000000c', 'a')",
      "SELECT format('%500000000c', 'a')",
      "SELECT sqlite_log(0, 'msg')",
      "SELECT load_extension('evil')",
      'SELECT "zeroblob"(1000000)',
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_FORBIDDEN_FUNCTION");
    }

    // Spoofed/whitespace/keyword table aliases, CTE names, and OFFSET/WINDOW FROM escapes
    for (const bad of [
      'SELECT * FROM turns AS "a b"',
      'SELECT * FROM turns AS "t USING INDEX fake"',
      'SELECT * FROM turns_fts AS "a b"',
      'SELECT count(*) FROM sessions AS "a VIRTUAL TABLE" JOIN sessions AS "b VIRTUAL TABLE" ON "a VIRTUAL TABLE".id != "b VIRTUAL TABLE".id',
      'WITH "x VIRTUAL TABLE INDEX 0:=" AS MATERIALIZED (SELECT id FROM sessions) SELECT * FROM "x VIRTUAL TABLE INDEX 0:="',
      "SELECT m.key, m.value FROM sessions OFFSET, meta m WHERE m.key = 'x'",
      "SELECT m.name FROM sessions OFFSET JOIN sqlite_master m ON m.type = 'table'",
      "SELECT * FROM turns OFFSET WHERE OFFSET.text LIKE '%x%'",
      "SELECT * FROM turns_fts WINDOW",
      "SELECT m.key FROM sessions s JOIN sessions AS offset ON s.id = offset.id, meta m",
      "SELECT m.key FROM (SELECT id FROM sessions) WINDOW, meta m",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_SYNTAX");
    }

    // INDEXED BY / NOT INDEXED (both aliased and unaliased)
    for (const bad of [
      "SELECT id FROM sessions NOT INDEXED",
      "SELECT id FROM sessions s NOT INDEXED",
      "SELECT id FROM sessions s INDEXED BY sessions_time",
      "SELECT id FROM sessions INDEXED BY sessions_time",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_FULL_TABLE_SCAN");
    }

    // Cartesian joins in every disguise (including post-JOIN / USING comma joins & CASE tautologies)
    for (const bad of [
      "SELECT * FROM sessions, turns",
      "SELECT * FROM sessions CROSS JOIN turns",
      "SELECT * FROM sessions NATURAL JOIN turns",
      "SELECT * FROM sessions JOIN turns",
      "SELECT * FROM sessions s JOIN turns t ON 1 = 1",
      "SELECT * FROM sessions s JOIN turns t ON (1 = 1)",
      "SELECT * FROM sessions s JOIN turns t ON true",
      "SELECT * FROM sessions s JOIN turns t ON abs(1) = 1",
      "SELECT * FROM sessions s JOIN turns t ON CASE WHEN 1 = 1 THEN 1 END",
      "SELECT * FROM (sessions, turns)",
      "SELECT s.id, m.value FROM sessions s JOIN sessions s1 ON s.id = s1.id, meta m",
      "SELECT s.id, m.value FROM sessions s JOIN sessions s1 USING (id), meta m",
      "SELECT s.id FROM sessions s JOIN sessions s1 ON s.id = s1.id, pragma_table_info('meta') p",
      "SELECT t.text FROM sessions s JOIN sessions s1 ON s.id = s1.id, turns t",
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_CARTESIAN_JOIN");
    }

    // LIKE / GLOB > 50 UTF-8 bytes, concatenation, COLLATE/operator chaining, non-literal, or functional like()
    for (const bad of [
      `SELECT id FROM sessions WHERE project LIKE '${"a".repeat(MAX_LIKE_PATTERN_BYTES + 1)}'`,
      `SELECT id FROM sessions WHERE project GLOB '${"a".repeat(MAX_LIKE_PATTERN_BYTES + 1)}'`,
      `SELECT id FROM sessions WHERE project LIKE '${"é".repeat(26)}'`,
      "SELECT id FROM sessions WHERE project LIKE '%' || 'abc'",
      "SELECT id FROM sessions WHERE project LIKE 'a' COLLATE BINARY || 'b'",
      "SELECT id FROM sessions WHERE project GLOB 'a' COLLATE NOCASE || 'b'",
      `SELECT id FROM sessions WHERE project LIKE '{"p":"abc"}' ->> '$.p'`,
      "SELECT id FROM sessions WHERE project LIKE harness",
      `SELECT id FROM sessions WHERE like('${"a".repeat(51)}', project)`,
      "SELECT id FROM sessions WHERE like('%' || 'abc', project)",
      `SELECT id FROM sessions WHERE glob('${"a".repeat(51)}', project)`,
    ]) {
      expectGuardCode(() => validateReadOnlySql(bad), "SQL_LIKE_TOO_LONG");
    }
  });

  it("rejects recursive steps, unindexed/automatic turns scans, unconstrained turns_fts scans, FTS5 nested-loop joins, and correlated subquery scans in EXPLAIN plans", () => {
    const validated = { turnsAliases: new Set(["turns", "t"]), ftsAliases: new Set(["turns_fts"]) };
    const emptyValidated = { turnsAliases: new Set<string>(), ftsAliases: new Set<string>() };

    expectGuardCode(
      () => assertSafeQueryPlan([{ parent: 0, detail: "RECURSIVE STEP" }], validated),
      "SQL_RECURSIVE_CTE",
    );
    // Unconditional match on literal `turns` / `turns_fts` even when alias sets are empty.
    expectGuardCode(
      () => assertSafeQueryPlan([{ parent: 0, detail: "SCAN turns" }], emptyValidated),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [{ parent: 0, detail: "SCAN turns_fts VIRTUAL TABLE INDEX 0:" }],
          emptyValidated,
        ),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () => assertSafeQueryPlan([{ parent: 0, detail: "SCAN t" }], validated),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [{ parent: 0, detail: "SEARCH t USING AUTOMATIC PARTIAL COVERING INDEX (role=?)" }],
          validated,
        ),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [{ parent: 0, detail: "SCAN turns_fts VIRTUAL TABLE INDEX 64:" }],
          validated,
        ),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [{ parent: 0, detail: "SCAN turns_fts VIRTUAL TABLE INDEX 192:" }],
          validated,
        ),
      "SQL_FULL_TABLE_SCAN",
    );
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [
            { parent: 0, detail: "SCAN s1 USING COVERING INDEX sqlite_autoindex_sessions_1" },
            { parent: 0, detail: "SCAN s2 USING COVERING INDEX sqlite_autoindex_sessions_1" },
          ],
          validated,
        ),
      "SQL_CARTESIAN_JOIN",
    );
    // Multi-row FTS5 MATCH paired with another SCAN is rejected as quadratic.
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [
            { parent: 0, detail: "SCAN f1 VIRTUAL TABLE INDEX 0:M0" },
            { parent: 0, detail: "SCAN f2 VIRTUAL TABLE INDEX 0:M0" },
          ],
          { turnsAliases: new Set(), ftsAliases: new Set(["f1", "f2"]) },
        ),
      "SQL_CARTESIAN_JOIN",
    );
    // SCAN inside a CORRELATED subquery is rejected as O(N*M).
    expectGuardCode(
      () =>
        assertSafeQueryPlan(
          [
            {
              id: 2,
              parent: 0,
              detail: "SCAN s1 USING COVERING INDEX sqlite_autoindex_sessions_1",
            },
            { id: 6, parent: 0, detail: "CORRELATED SCALAR SUBQUERY 1" },
            {
              id: 11,
              parent: 6,
              detail: "SCAN s2 USING COVERING INDEX sqlite_autoindex_sessions_1",
            },
          ],
          emptyValidated,
        ),
      "SQL_CARTESIAN_JOIN",
    );

    // Indexed plans, indexed correlated subqueries, and UNION ALL (separate parents) pass cleanly.
    expect(() =>
      assertSafeQueryPlan(
        [
          { id: 2, parent: 0, detail: "SCAN s1 USING COVERING INDEX sqlite_autoindex_sessions_1" },
          { id: 6, parent: 0, detail: "CORRELATED SCALAR SUBQUERY 1" },
          {
            id: 11,
            parent: 6,
            detail: "SEARCH t USING COVERING INDEX turns_session (session_id=?)",
          },
        ],
        validated,
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeQueryPlan(
        [
          { parent: 0, detail: "SCAN turns_fts VIRTUAL TABLE INDEX 0:M1" },
          { parent: 0, detail: "SEARCH t USING INTEGER PRIMARY KEY (rowid=?)" },
        ],
        validated,
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeQueryPlan(
        [
          { parent: 1, detail: "SCAN sessions" },
          { parent: 2, detail: "SCAN sessions" },
        ],
        validated,
      ),
    ).not.toThrow();
  });

  it("enforces per-user hourly rowsRead budgets, rejects invalid budget limits, and resets cleanly on the next UTC hour", () => {
    expect(() => new HourlyRowsReadBudget(0)).toThrow(RangeError);
    expect(() => new HourlyRowsReadBudget(0.5)).toThrow(RangeError);
    expect(() => new HourlyRowsReadBudget(-10)).toThrow(RangeError);
    expect(() => new HourlyRowsReadBudget(Number.NaN)).toThrow(RangeError);

    const budget = new HourlyRowsReadBudget(100);
    const hour1 = Date.UTC(2026, 11, 13, 10, 15, 0);
    const hour2 = Date.UTC(2026, 11, 13, 11, 0, 0);

    expect(budget.check("alice", hour1).remaining).toBe(100);
    expect(budget.record("alice", 60, hour1).remaining).toBe(40);
    expect(budget.record("alice", 40, hour1).remaining).toBe(0);

    expectGuardCode(() => budget.check("alice", hour1), "ROW_BUDGET");
    expect(budget.check("bob", hour1).remaining).toBe(100);

    expect(budget.check("alice", hour2).remaining).toBe(100);
  });
});
