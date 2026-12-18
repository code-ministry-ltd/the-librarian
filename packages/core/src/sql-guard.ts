// Strict read-only SQL escape-hatch guard for `query_sessions` (spec §8.1, §11.1, §14).
//
// Enforces four defense-in-depth layers in pure Web-Standard TypeScript (zero
// `node:*` imports, identical behaviour on Node `node:sqlite` and Cloudflare
// Durable Object SQLite):
//   1. Scope-aware single-`SELECT` / non-recursive `WITH ... SELECT` lexer & walker
//      forbidding writes, DDL, PRAGMA/ATTACH/transactions, dangerous/OOM functions,
//      non-allowlisted tables (including `pragma_*`/`sqlite_*`/FTS shadow tables),
//      explicit AND implicit recursive CTEs, CTE scope leaks, spoofed/whitespace
//      table aliases, `INDEXED BY` / `NOT INDEXED`, Cartesian joins, and >50-byte
//      LIKE/GLOB patterns.
//   2. `EXPLAIN QUERY PLAN` check rejecting `RECURSIVE STEP` plans, unindexed full
//      table scans on `turns`, unconstrained `turns_fts` scans (including `ORDER BY
//      rowid` bitmask plans), and quadratic nested-loop full-scan joins.
//   3. Strict row cap (`LIMIT 200`) and serialized UTF-8 byte cap (64 KiB).
//   4. Per-user hourly `rowsRead` budget enforcement (default 5,000,000 rows/hr).

import type { SqlDb, SqlRow } from "./db/types.js";

export const MAX_SQL_LENGTH_BYTES = 8_192;
export const MAX_SQL_ROWS = 200;
export const MAX_SQL_OUTPUT_BYTES = 65_536;
export const MAX_LIKE_PATTERN_BYTES = 50;
export const DEFAULT_HOURLY_ROWS_READ_BUDGET = 5_000_000;

const HOUR_MS = 3_600_000;
const TEXT_ENCODER = new TextEncoder();
const SIMPLE_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export const ALLOWED_SQL_TABLES: ReadonlySet<string> = new Set([
  "sessions",
  "turns",
  "turns_fts",
  "usage_events",
  "usage_daily",
  "mcp_events",
]);

export type SqlGuardErrorCode =
  | "SQL_EMPTY"
  | "SQL_TOO_LONG"
  | "SQL_SYNTAX"
  | "SQL_MULTI_STATEMENT"
  | "SQL_NOT_SELECT"
  | "SQL_FORBIDDEN_KEYWORD"
  | "SQL_FORBIDDEN_FUNCTION"
  | "SQL_FORBIDDEN_TABLE"
  | "SQL_RECURSIVE_CTE"
  | "SQL_CARTESIAN_JOIN"
  | "SQL_LIKE_TOO_LONG"
  | "SQL_FULL_TABLE_SCAN"
  | "ROW_BUDGET"
  | "SQL_EXECUTION_ERROR";

export class SqlGuardError extends Error {
  readonly code: SqlGuardErrorCode;

  constructor(code: SqlGuardErrorCode, message: string) {
    super(message);
    this.name = "SqlGuardError";
    this.code = code;
  }
}

export interface RowsReadBudgetState {
  used: number;
  remaining: number;
  resetAtMs: number;
}

export interface RowsReadBudget {
  check(bucketKey: string, nowMs?: number): RowsReadBudgetState;
  record(bucketKey: string, rowsRead: number, nowMs?: number): RowsReadBudgetState;
  getUsage(bucketKey: string, nowMs?: number): RowsReadBudgetState;
}

interface BucketEntry {
  hourBucket: number;
  used: number;
}

/**
 * In-memory per-user/per-shelf hourly `rowsRead` budget tracker.
 * Uses fixed UTC hour windows (`Math.floor(nowMs / 3_600_000)`) and prunes
 * expired buckets opportunistically so memory stays bounded.
 */
export class HourlyRowsReadBudget implements RowsReadBudget {
  readonly maxRowsPerHour: number;
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(maxRowsPerHour = DEFAULT_HOURLY_ROWS_READ_BUDGET) {
    if (!Number.isFinite(maxRowsPerHour) || Math.floor(maxRowsPerHour) < 1) {
      throw new RangeError("maxRowsPerHour must be a finite number >= 1");
    }
    this.maxRowsPerHour = Math.floor(maxRowsPerHour);
  }

  private getEntry(bucketKey: string, nowMs: number): BucketEntry {
    const hourBucket = Math.floor(nowMs / HOUR_MS);
    const existing = this.buckets.get(bucketKey);
    if (existing && existing.hourBucket === hourBucket) {
      return existing;
    }
    if (this.buckets.size > 1000) {
      for (const [k, v] of this.buckets) {
        if (v.hourBucket !== hourBucket) this.buckets.delete(k);
      }
    }
    const fresh: BucketEntry = { hourBucket, used: 0 };
    this.buckets.set(bucketKey, fresh);
    return fresh;
  }

  getUsage(bucketKey: string, nowMs = Date.now()): RowsReadBudgetState {
    const entry = this.getEntry(bucketKey, nowMs);
    const resetAtMs = (entry.hourBucket + 1) * HOUR_MS;
    return {
      used: entry.used,
      remaining: Math.max(0, this.maxRowsPerHour - entry.used),
      resetAtMs,
    };
  }

  check(bucketKey: string, nowMs = Date.now()): RowsReadBudgetState {
    const state = this.getUsage(bucketKey, nowMs);
    if (state.used >= this.maxRowsPerHour) {
      const resetIso = new Date(state.resetAtMs).toISOString();
      throw new SqlGuardError(
        "ROW_BUDGET",
        `Hourly SQL row-read budget (${this.maxRowsPerHour.toLocaleString("en-US")} rows/hr) exhausted; resets at ${resetIso}. Use narrower filters or search_sessions.`,
      );
    }
    return state;
  }

  record(bucketKey: string, rowsRead: number, nowMs = Date.now()): RowsReadBudgetState {
    const entry = this.getEntry(bucketKey, nowMs);
    const delta = Number.isFinite(rowsRead) && rowsRead > 0 ? Math.round(rowsRead) : 0;
    entry.used += delta;
    const resetAtMs = (entry.hourBucket + 1) * HOUR_MS;
    return {
      used: entry.used,
      remaining: Math.max(0, this.maxRowsPerHour - entry.used),
      resetAtMs,
    };
  }
}

type TokenKind = "word" | "quoted_id" | "string" | "number" | "punct" | "op";

interface SqlToken {
  kind: TokenKind;
  raw: string;
  /** Uppercased keyword for `word`, unquoted identifier for `quoted_id`, decoded text for `string`. */
  value: string;
}

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "CREATE",
  "ALTER",
  "TRUNCATE",
  "UPSERT",
  "MERGE",
  "INTO",
  "PRAGMA",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "REINDEX",
  "ANALYZE",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "EXPLAIN",
  "TRIGGER",
  "VIEW",
  "INDEX",
  "TEMP",
  "TEMPORARY",
]);

const FORBIDDEN_FUNCTIONS = new Set([
  "load_extension",
  "zeroblob",
  "randomblob",
  "printf",
  "format",
  "fts5",
  "fts5_source_id",
]);

function isForbiddenFunction(nameLower: string): boolean {
  return FORBIDDEN_FUNCTIONS.has(nameLower) || nameLower.startsWith("sqlite_");
}

/** Keywords that unconditionally terminate a `FROM` clause at depth 0 of a `SELECT`. */
const FROM_TERMINATOR_KEYWORDS = new Set([
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "LIMIT",
  "UNION",
  "INTERSECT",
  "EXCEPT",
]);

/** Keywords that can begin a join modifier inside a `FROM` clause. */
const JOIN_PREFIX_KEYWORDS = new Set([
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "OUTER",
  "CROSS",
  "NATURAL",
]);

/** Keywords forbidden as table aliases (both implicit and explicit `AS`) or CTE names. */
const RESERVED_ALIAS_KEYWORDS = new Set([
  ...FROM_TERMINATOR_KEYWORDS,
  ...JOIN_PREFIX_KEYWORDS,
  "OFFSET",
  "WINDOW",
  "ON",
  "USING",
  "NOT",
  "INDEXED",
  "BY",
  "VALUES",
  "SET",
  "FROM",
  "SELECT",
  "AS",
]);

/** Tokens permitted immediately after a `LIKE`/`GLOB` string-literal pattern (lower precedence than LIKE/GLOB). */
const LIKE_RHS_FOLLOW_KEYWORDS = new Set([
  "ESCAPE",
  "AND",
  "OR",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "AS",
  "IS",
  "FROM",
  "WHERE",
  "GROUP",
  "HAVING",
  "WINDOW",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "UNION",
  "INTERSECT",
  "EXCEPT",
]);

const LIKE_RHS_FOLLOW_OPS = new Set(["=", "==", "!=", "<>", "<", "<=", ">", ">="]);

/** Non-column expression keywords ignored when verifying a `JOIN ... ON` clause references columns. */
const NON_COLUMN_ON_KEYWORDS = new Set([
  "TRUE",
  "FALSE",
  "NULL",
  "AND",
  "OR",
  "NOT",
  "IS",
  "IN",
  "BETWEEN",
  "LIKE",
  "GLOB",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "CAST",
  "AS",
  "EXISTS",
  "ESCAPE",
  "COLLATE",
]);

function utf8Bytes(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

/**
 * SQLite-aware lexer that strips `--` and `/* ... *\/` comments while keeping
 * string literals, blob literals, quoted identifiers (`"..."`, `` `...` ``, `[...]`),
 * numbers, operators, and punctuation intact.
 */
function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) {
        throw new SqlGuardError("SQL_SYNTAX", "Unterminated block comment in SQL query.");
      }
      i = end + 2;
      continue;
    }

    if ((ch === "x" || ch === "X") && sql[i + 1] === "'") {
      let j = i + 2;
      while (j < n && sql[j] !== "'") j += 1;
      if (j >= n) {
        throw new SqlGuardError("SQL_SYNTAX", "Unterminated blob literal in SQL query.");
      }
      tokens.push({ kind: "string", raw: sql.slice(i, j + 1), value: sql.slice(i + 2, j) });
      i = j + 1;
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      let decoded = "";
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            decoded += "'";
            j += 2;
            continue;
          }
          break;
        }
        decoded += sql[j];
        j += 1;
      }
      if (j >= n || sql[j] !== "'") {
        throw new SqlGuardError("SQL_SYNTAX", "Unterminated string literal in SQL query.");
      }
      tokens.push({ kind: "string", raw: sql.slice(i, j + 1), value: decoded });
      i = j + 1;
      continue;
    }

    if (ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      let decoded = "";
      while (j < n) {
        if (sql[j] === quote) {
          if (sql[j + 1] === quote) {
            decoded += quote;
            j += 2;
            continue;
          }
          break;
        }
        decoded += sql[j];
        j += 1;
      }
      if (j >= n || sql[j] !== quote) {
        throw new SqlGuardError("SQL_SYNTAX", "Unterminated quoted identifier in SQL query.");
      }
      tokens.push({ kind: "quoted_id", raw: sql.slice(i, j + 1), value: decoded });
      i = j + 1;
      continue;
    }

    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      if (end === -1) {
        throw new SqlGuardError("SQL_SYNTAX", "Unterminated bracket identifier in SQL query.");
      }
      tokens.push({
        kind: "quoted_id",
        raw: sql.slice(i, end + 1),
        value: sql.slice(i + 1, end),
      });
      i = end + 1;
      continue;
    }

    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && i + 1 < n && sql[i + 1]! >= "0" && sql[i + 1]! <= "9")
    ) {
      let j = i;
      if (ch === "0" && (sql[i + 1] === "x" || sql[i + 1] === "X")) {
        j += 2;
        while (j < n && /[0-9a-fA-F]/.test(sql[j]!)) j += 1;
      } else {
        while (j < n && /[0-9.]/.test(sql[j]!)) j += 1;
        if ((sql[j] === "e" || sql[j] === "E") && j + 1 < n) {
          j += 1;
          if (sql[j] === "+" || sql[j] === "-") j += 1;
          while (j < n && /[0-9]/.test(sql[j]!)) j += 1;
        }
      }
      const raw = sql.slice(i, j);
      tokens.push({ kind: "number", raw, value: raw });
      i = j;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(sql[j]!)) j += 1;
      const raw = sql.slice(i, j);
      tokens.push({ kind: "word", raw, value: raw.toUpperCase() });
      i = j;
      continue;
    }

    const three = sql.slice(i, i + 3);
    if (three === "->>") {
      tokens.push({ kind: "op", raw: three, value: three });
      i += 3;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (
      two === "||" ||
      two === "!=" ||
      two === "<>" ||
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "<<" ||
      two === ">>" ||
      two === "->"
    ) {
      tokens.push({ kind: "op", raw: two, value: two });
      i += 2;
      continue;
    }

    if ("();,.*".includes(ch)) {
      tokens.push({ kind: "punct", raw: ch, value: ch });
      i += 1;
      continue;
    }
    if ("=<>+-/%&|~!?@:$".includes(ch)) {
      tokens.push({ kind: "op", raw: ch, value: ch });
      i += 1;
      continue;
    }

    throw new SqlGuardError("SQL_SYNTAX", `Unexpected character '${ch}' in SQL query.`);
  }

  return tokens;
}

function isWord(tok: SqlToken | undefined, keyword: string): boolean {
  return tok?.kind === "word" && tok.value === keyword;
}

function isPunct(tok: SqlToken | undefined, symbol: string): boolean {
  return tok?.kind === "punct" && tok.value === symbol;
}

function identLower(tok: SqlToken): string {
  return (tok.kind === "quoted_id" ? tok.value : tok.raw).toLowerCase();
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number, limit: number): number {
  let depth = 0;
  for (let i = openIndex; i < limit; i++) {
    if (isPunct(tokens[i], "(")) depth += 1;
    else if (isPunct(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new SqlGuardError("SQL_SYNTAX", "Unbalanced parentheses in SQL query.");
}

function isReservedCteName(name: string): boolean {
  return (
    ALLOWED_SQL_TABLES.has(name) ||
    name.startsWith("sqlite_") ||
    name.startsWith("pragma_") ||
    name.startsWith("turns_fts") ||
    name === "meta" ||
    name === "schema_migrations"
  );
}

interface ValidationContext {
  turnsAliases: Set<string>;
  ftsAliases: Set<string>;
}

function isFromClauseTerminator(tokens: readonly SqlToken[], index: number, end: number): boolean {
  const tok = tokens[index];
  if (!tok || tok.kind !== "word") return false;
  if (FROM_TERMINATOR_KEYWORDS.has(tok.value)) return true;
  // `WINDOW` terminates FROM only when starting a real `WINDOW <name> AS (...)` definition,
  // preventing `FROM sessions WINDOW, meta m` alias escapes.
  if (tok.value === "WINDOW" && index + 3 < end) {
    const winName = tokens[index + 1];
    return (
      (winName?.kind === "word" || winName?.kind === "quoted_id") &&
      isWord(tokens[index + 2], "AS") &&
      isPunct(tokens[index + 3], "(")
    );
  }
  return false;
}

function isColumnRefToken(tokens: readonly SqlToken[], index: number, end: number): boolean {
  const t = tokens[index]!;
  if (index + 1 < end && isPunct(tokens[index + 1], "(")) return false;
  if (t.kind === "quoted_id") return true;
  return t.kind === "word" && !NON_COLUMN_ON_KEYWORDS.has(t.value);
}

/**
 * Parse an optional table alias (`[AS] <ident>`), strictly requiring simple SQL
 * identifiers (no whitespace, punctuation, or reserved clause/join keywords like
 * `OFFSET`/`WINDOW`) so aliases can never escape `FROM` or spoof `EXPLAIN QUERY PLAN`.
 */
function parseOptionalAlias(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
): { alias: string | null; nextIndex: number } {
  if (start >= end) return { alias: null, nextIndex: start };
  const tok = tokens[start]!;

  if (isWord(tok, "AS")) {
    const nameTok = tokens[start + 1];
    if (start + 1 >= end || !nameTok || (nameTok.kind !== "word" && nameTok.kind !== "quoted_id")) {
      throw new SqlGuardError("SQL_SYNTAX", "Expected alias identifier after AS.");
    }
    const rawName = nameTok.kind === "quoted_id" ? nameTok.value : nameTok.raw;
    if (!SIMPLE_ALIAS_RE.test(rawName) || RESERVED_ALIAS_KEYWORDS.has(rawName.toUpperCase())) {
      throw new SqlGuardError(
        "SQL_SYNTAX",
        `Table alias '${rawName}' must be a simple non-keyword SQL identifier.`,
      );
    }
    return { alias: rawName.toLowerCase(), nextIndex: start + 2 };
  }

  if (tok.kind === "quoted_id") {
    if (!SIMPLE_ALIAS_RE.test(tok.value) || RESERVED_ALIAS_KEYWORDS.has(tok.value.toUpperCase())) {
      throw new SqlGuardError(
        "SQL_SYNTAX",
        `Table alias '${tok.value}' must be a simple non-keyword SQL identifier.`,
      );
    }
    return { alias: tok.value.toLowerCase(), nextIndex: start + 1 };
  }

  if (tok.kind === "word" && !RESERVED_ALIAS_KEYWORDS.has(tok.value)) {
    return { alias: tok.raw.toLowerCase(), nextIndex: start + 1 };
  }

  return { alias: null, nextIndex: start };
}

/**
 * Validate a single relation target in a `FROM` or `JOIN` clause:
 * - `(SELECT ...)` / `(WITH ...)` subquery (recursively validated in current CTE scope)
 * - Allowlisted table or in-scope CTE (blocking schema qualifiers, TVFs, and `INDEXED BY` / `NOT INDEXED`).
 */
function parseRelationTarget(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  cteScope: ReadonlySet<string>,
  ctx: ValidationContext,
): number {
  if (start >= end) {
    throw new SqlGuardError("SQL_SYNTAX", "Expected table name or subquery after FROM/JOIN.");
  }
  const tok = tokens[start]!;

  if (isPunct(tok, "(")) {
    const closeIdx = findMatchingParen(tokens, start, end);
    const innerFirst = tokens[start + 1];
    if (!isWord(innerFirst, "SELECT") && !isWord(innerFirst, "WITH")) {
      throw new SqlGuardError(
        "SQL_CARTESIAN_JOIN",
        "Parenthesized expressions in FROM/JOIN are only allowed for (SELECT ...) subqueries.",
      );
    }
    validateQueryBlock(tokens, start + 1, closeIdx, cteScope, ctx);
    const { nextIndex } = parseOptionalAlias(tokens, closeIdx + 1, end);
    return nextIndex;
  }

  if (tok.kind !== "word" && tok.kind !== "quoted_id") {
    throw new SqlGuardError(
      "SQL_SYNTAX",
      `Expected table name after FROM/JOIN (got '${tok.raw}').`,
    );
  }

  if (start + 1 < end && isPunct(tokens[start + 1], ".")) {
    throw new SqlGuardError(
      "SQL_FORBIDDEN_TABLE",
      `Schema-qualified table references ('${tok.raw}.*') are not permitted; query allowlisted tables directly.`,
    );
  }

  if (start + 1 < end && isPunct(tokens[start + 1], "(")) {
    throw new SqlGuardError(
      "SQL_FORBIDDEN_TABLE",
      `Table-valued function '${tok.raw}(...)' is not permitted; query allowlisted tables directly.`,
    );
  }

  const tableName = identLower(tok);
  if (!ALLOWED_SQL_TABLES.has(tableName) && !cteScope.has(tableName)) {
    throw new SqlGuardError(
      "SQL_FORBIDDEN_TABLE",
      `Table '${tableName}' is not accessible via query_sessions. Allowed tables: ${Array.from(ALLOWED_SQL_TABLES).join(", ")}.`,
    );
  }

  const { alias, nextIndex } = parseOptionalAlias(tokens, start + 1, end);

  // Reject `INDEXED BY <idx>` and `NOT INDEXED` hints (checked after alias parsing,
  // with `NOT` and `INDEXED` in `ALIAS_STOP_KEYWORDS` so unaliased forms are caught too).
  if (
    nextIndex < end &&
    ((isWord(tokens[nextIndex], "NOT") && isWord(tokens[nextIndex + 1], "INDEXED")) ||
      (isWord(tokens[nextIndex], "INDEXED") && isWord(tokens[nextIndex + 1], "BY")))
  ) {
    throw new SqlGuardError(
      "SQL_FULL_TABLE_SCAN",
      "'INDEXED BY' and 'NOT INDEXED' query hints are not permitted.",
    );
  }

  if (tableName === "turns") {
    ctx.turnsAliases.add("turns");
    if (alias) ctx.turnsAliases.add(alias);
  } else if (tableName === "turns_fts") {
    ctx.ftsAliases.add("turns_fts");
    if (alias) ctx.ftsAliases.add(alias);
  }

  return nextIndex;
}

/**
 * Validate a parenthesized group `( ... )` starting at `openIndex`:
 * - If it begins with `SELECT` or `WITH`, validate as a nested query block.
 * - Otherwise, scan its interior recursively for nested subqueries and optionally
 *   report whether any column identifier reference was seen (for `JOIN ... ON`).
 */
function validateParenGroup(
  tokens: readonly SqlToken[],
  openIndex: number,
  end: number,
  cteScope: ReadonlySet<string>,
  ctx: ValidationContext,
  trackColumnRefs = false,
): { closeIdx: number; sawColumnRef: boolean } {
  const closeIdx = findMatchingParen(tokens, openIndex, end);
  const innerFirst = tokens[openIndex + 1];
  if (isWord(innerFirst, "SELECT") || isWord(innerFirst, "WITH")) {
    validateQueryBlock(tokens, openIndex + 1, closeIdx, cteScope, ctx);
    return { closeIdx, sawColumnRef: false };
  }
  const sawColumnRef = scanExpressionSlice(
    tokens,
    openIndex + 1,
    closeIdx,
    cteScope,
    ctx,
    trackColumnRefs,
  );
  return { closeIdx, sawColumnRef };
}

/**
 * Scan any nested `(SELECT ...)` / `(WITH ...)` subqueries inside an expression
 * token slice `[start, end)` using the enclosing CTE scope. When `trackColumnRefs`
 * is true, also returns whether a non-constant column reference appeared.
 */
function scanExpressionSlice(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  cteScope: ReadonlySet<string>,
  ctx: ValidationContext,
  trackColumnRefs = false,
): boolean {
  let i = start;
  let sawColumnRef = false;
  while (i < end) {
    const t = tokens[i]!;
    if (isPunct(t, "(")) {
      const group = validateParenGroup(tokens, i, end, cteScope, ctx, trackColumnRefs);
      if (group.sawColumnRef) sawColumnRef = true;
      i = group.closeIdx + 1;
      continue;
    }
    if (trackColumnRefs && isColumnRefToken(tokens, i, end)) {
      sawColumnRef = true;
    }
    i += 1;
  }
  return sawColumnRef;
}

/**
 * Validate a `JOIN`'s `ON <expr>` or `USING (...)` clause and return the index of the
 * next token in the `FROM` clause.
 */
function parseJoinCondition(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  cteScope: ReadonlySet<string>,
  ctx: ValidationContext,
): number {
  if (start >= end) {
    throw new SqlGuardError(
      "SQL_CARTESIAN_JOIN",
      "Every JOIN must specify an explicit ON or USING join predicate (Cartesian joins are forbidden).",
    );
  }

  if (isWord(tokens[start], "USING")) {
    if (start + 1 >= end || !isPunct(tokens[start + 1], "(")) {
      throw new SqlGuardError("SQL_SYNTAX", "Expected '(' after USING.");
    }
    const closeIdx = findMatchingParen(tokens, start + 1, end);
    return closeIdx + 1;
  }

  if (!isWord(tokens[start], "ON")) {
    throw new SqlGuardError(
      "SQL_CARTESIAN_JOIN",
      "Every JOIN must specify an explicit ON or USING join predicate (Cartesian joins are forbidden).",
    );
  }

  // Consume the ON predicate up to the next top-level JOIN prefix, comma, or FROM terminator.
  let i = start + 1;
  let sawColumnRef = false;
  while (i < end) {
    const t = tokens[i]!;
    if (isPunct(t, "(")) {
      const group = validateParenGroup(tokens, i, end, cteScope, ctx, true);
      if (group.sawColumnRef) sawColumnRef = true;
      i = group.closeIdx + 1;
      continue;
    }
    if (isPunct(t, ",")) {
      throw new SqlGuardError(
        "SQL_CARTESIAN_JOIN",
        "Comma-separated tables in FROM (implicit Cartesian join) are forbidden; use explicit JOIN ... ON.",
      );
    }
    if (
      isFromClauseTerminator(tokens, i, end) ||
      (t.kind === "word" && JOIN_PREFIX_KEYWORDS.has(t.value))
    ) {
      break;
    }
    if (isColumnRefToken(tokens, i, end)) {
      sawColumnRef = true;
    }
    i += 1;
  }

  if (!sawColumnRef) {
    throw new SqlGuardError(
      "SQL_CARTESIAN_JOIN",
      "JOIN ON clause must reference table columns (constant tautologies like ON 1=1 are forbidden).",
    );
  }

  return i;
}

/**
 * Consume an entire `FROM` clause starting immediately after the `FROM` keyword,
 * validating the initial relation and every subsequent `JOIN` up to the next
 * `SELECT` clause boundary. Rejects any top-level comma join, `CROSS JOIN`,
 * `NATURAL JOIN`, `INDEXED BY` / `NOT INDEXED`, or unexpected trailing tokens.
 */
function parseFromClause(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  cteScope: ReadonlySet<string>,
  ctx: ValidationContext,
): number {
  let i = parseRelationTarget(tokens, start, end, cteScope, ctx);

  while (i < end) {
    const tok = tokens[i]!;

    if (isFromClauseTerminator(tokens, i, end)) {
      break;
    }

    if (isPunct(tok, ",")) {
      throw new SqlGuardError(
        "SQL_CARTESIAN_JOIN",
        "Comma-separated tables in FROM (implicit Cartesian join) are forbidden; use explicit JOIN ... ON.",
      );
    }

    if (isWord(tok, "CROSS")) {
      throw new SqlGuardError(
        "SQL_CARTESIAN_JOIN",
        "CROSS JOIN is forbidden; use an explicit indexed JOIN with ON/USING.",
      );
    }

    if (isWord(tok, "NATURAL")) {
      throw new SqlGuardError(
        "SQL_CARTESIAN_JOIN",
        "NATURAL JOIN is forbidden; specify explicit join keys with ON or USING.",
      );
    }

    // Consume valid join modifiers (`INNER`, `LEFT [OUTER]`, `RIGHT [OUTER]`, `FULL [OUTER]`) -> `JOIN`.
    if (
      isWord(tok, "INNER") ||
      isWord(tok, "LEFT") ||
      isWord(tok, "RIGHT") ||
      isWord(tok, "FULL")
    ) {
      i += 1;
      if (i < end && isWord(tokens[i], "OUTER")) i += 1;
      if (i >= end || !isWord(tokens[i], "JOIN")) {
        throw new SqlGuardError("SQL_SYNTAX", `Expected JOIN after '${tok.raw}'.`);
      }
    } else if (!isWord(tok, "JOIN")) {
      throw new SqlGuardError("SQL_SYNTAX", `Unexpected token '${tok.raw}' inside FROM clause.`);
    }

    // `tokens[i]` is `JOIN`
    i = parseRelationTarget(tokens, i + 1, end, cteScope, ctx);
    i = parseJoinCondition(tokens, i, end, cteScope, ctx);
  }

  return i;
}

/**
 * Scope-aware recursive query-block validator for `[start, end)`.
 * Handles optional `WITH` CTE lists (adding each CTE name ONLY AFTER validating
 * its body so implicit self/mutual recursion is statically impossible and CTE
 * names never leak out of their owning block) plus compound `SELECT` branches.
 */
function validateQueryBlock(
  tokens: readonly SqlToken[],
  start: number,
  end: number,
  outerCteScope: ReadonlySet<string>,
  ctx: ValidationContext,
): void {
  if (start >= end) {
    throw new SqlGuardError("SQL_EMPTY", "SQL subquery must not be empty.");
  }

  let i = start;
  const localCteScope = new Set<string>(outerCteScope);

  if (isWord(tokens[i], "WITH")) {
    i += 1;
    const declaredHere = new Set<string>();

    while (i < end) {
      const nameTok = tokens[i];
      if (!nameTok || (nameTok.kind !== "word" && nameTok.kind !== "quoted_id")) {
        throw new SqlGuardError("SQL_SYNTAX", "Expected CTE name after WITH.");
      }
      const rawCteName = nameTok.kind === "quoted_id" ? nameTok.value : nameTok.raw;
      if (
        !SIMPLE_ALIAS_RE.test(rawCteName) ||
        RESERVED_ALIAS_KEYWORDS.has(rawCteName.toUpperCase())
      ) {
        throw new SqlGuardError(
          "SQL_SYNTAX",
          `CTE name '${rawCteName}' must be a simple non-keyword SQL identifier.`,
        );
      }
      const cteName = rawCteName.toLowerCase();
      if (isReservedCteName(cteName)) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_TABLE",
          `CTE name '${cteName}' cannot shadow a built-in or restricted table name.`,
        );
      }
      if (declaredHere.has(cteName)) {
        throw new SqlGuardError("SQL_SYNTAX", `Duplicate CTE name '${cteName}' in WITH clause.`);
      }
      i += 1;

      if (i < end && isPunct(tokens[i], "(")) {
        i = findMatchingParen(tokens, i, end) + 1;
      }

      if (i >= end || !isWord(tokens[i], "AS")) {
        throw new SqlGuardError("SQL_SYNTAX", `Expected AS after CTE '${nameTok.raw}'.`);
      }
      i += 1;

      if (i < end && isWord(tokens[i], "NOT")) i += 1;
      if (i < end && isWord(tokens[i], "MATERIALIZED")) i += 1;

      if (i >= end || !isPunct(tokens[i], "(")) {
        throw new SqlGuardError("SQL_SYNTAX", `Expected '(' for CTE '${nameTok.raw}' body.`);
      }
      const bodyClose = findMatchingParen(tokens, i, end);
      const bodyFirst = tokens[i + 1];
      if (!isWord(bodyFirst, "SELECT") && !isWord(bodyFirst, "WITH")) {
        throw new SqlGuardError(
          "SQL_NOT_SELECT",
          `CTE '${nameTok.raw}' body must be a SELECT query.`,
        );
      }

      // Validate the CTE body with `cteName` explicitly absent from scope (even if
      // an outer CTE had the same name): this statically forbids SQLite's implicit
      // (keyword-free) recursive CTEs, shadowed nested recursion, and mutual recursion.
      const bodyScope = new Set<string>(localCteScope);
      bodyScope.delete(cteName);
      validateQueryBlock(tokens, i + 1, bodyClose, bodyScope, ctx);
      declaredHere.add(cteName);
      localCteScope.add(cteName);

      i = bodyClose + 1;
      if (i < end && isPunct(tokens[i], ",")) {
        i += 1;
        continue;
      }
      break;
    }
  }

  if (i >= end || !isWord(tokens[i], "SELECT")) {
    throw new SqlGuardError(
      "SQL_NOT_SELECT",
      `Only read-only SELECT queries are allowed (got '${tokens[i]?.raw ?? "EOF"}').`,
    );
  }

  // Walk one or more compound SELECT branches (`UNION [ALL]`, `INTERSECT`, `EXCEPT`).
  while (i < end) {
    if (!isWord(tokens[i], "SELECT")) {
      throw new SqlGuardError(
        "SQL_NOT_SELECT",
        `Expected SELECT in compound query (got '${tokens[i]?.raw ?? "EOF"}').`,
      );
    }
    i += 1;

    while (i < end) {
      const tok = tokens[i]!;
      if (isPunct(tok, "(")) {
        const group = validateParenGroup(tokens, i, end, localCteScope, ctx);
        i = group.closeIdx + 1;
        continue;
      }

      if (isWord(tok, "FROM")) {
        i = parseFromClause(tokens, i + 1, end, localCteScope, ctx);
        continue;
      }

      if (isWord(tok, "JOIN") || isWord(tok, "CROSS") || isWord(tok, "NATURAL")) {
        throw new SqlGuardError("SQL_SYNTAX", `Unexpected '${tok.raw}' outside FROM clause.`);
      }

      if (isWord(tok, "UNION") || isWord(tok, "INTERSECT") || isWord(tok, "EXCEPT")) {
        i += 1;
        if (isWord(tok, "UNION") && i < end && isWord(tokens[i], "ALL")) {
          i += 1;
        }
        break;
      }

      i += 1;
    }
  }
}

function validateLikeOrGlobRhs(tokens: readonly SqlToken[], opIndex: number): void {
  const rhs = tokens[opIndex + 1];
  if (!rhs || rhs.kind !== "string") {
    throw new SqlGuardError(
      "SQL_LIKE_TOO_LONG",
      `${tokens[opIndex]!.value} pattern must be a string literal of at most ${MAX_LIKE_PATTERN_BYTES} UTF-8 bytes; use search_sessions for dynamic or long text searches.`,
    );
  }
  const after = tokens[opIndex + 2];
  if (after) {
    const allowedFollow =
      isPunct(after, ")") ||
      isPunct(after, ",") ||
      (after.kind === "word" && LIKE_RHS_FOLLOW_KEYWORDS.has(after.value)) ||
      (after.kind === "op" && LIKE_RHS_FOLLOW_OPS.has(after.value));
    if (!allowedFollow) {
      throw new SqlGuardError(
        "SQL_LIKE_TOO_LONG",
        `Complex or chained ${tokens[opIndex]!.value} pattern expressions ('${after.raw}') are not permitted; use a single literal <= ${MAX_LIKE_PATTERN_BYTES} UTF-8 bytes or search_sessions.`,
      );
    }
  }
  if (utf8Bytes(rhs.value) > MAX_LIKE_PATTERN_BYTES) {
    throw new SqlGuardError(
      "SQL_LIKE_TOO_LONG",
      `${tokens[opIndex]!.value} pattern exceeds ${MAX_LIKE_PATTERN_BYTES} UTF-8 bytes; use search_sessions or a shorter pattern.`,
    );
  }
}

function validateLikeOrGlobFunctionCall(tokens: readonly SqlToken[], fnIndex: number): void {
  const firstArg = tokens[fnIndex + 2];
  const afterFirstArg = tokens[fnIndex + 3];
  if (!firstArg || firstArg.kind !== "string" || !isPunct(afterFirstArg, ",")) {
    throw new SqlGuardError(
      "SQL_LIKE_TOO_LONG",
      `${tokens[fnIndex]!.raw}() first argument must be a single string literal <= ${MAX_LIKE_PATTERN_BYTES} UTF-8 bytes; use search_sessions for complex text search.`,
    );
  }
  if (utf8Bytes(firstArg.value) > MAX_LIKE_PATTERN_BYTES) {
    throw new SqlGuardError(
      "SQL_LIKE_TOO_LONG",
      `${tokens[fnIndex]!.raw}() pattern exceeds ${MAX_LIKE_PATTERN_BYTES} UTF-8 bytes; use search_sessions or a shorter pattern.`,
    );
  }
}

export interface ValidatedSql {
  /** Comment-free, single-statement SQL reconstructed from validated tokens (safe to wrap). */
  normalizedSql: string;
  /** Table aliases referencing `turns` (always includes `"turns"` if `turns` is queried). */
  turnsAliases: ReadonlySet<string>;
  /** Table aliases referencing `turns_fts` (always includes `"turns_fts"` if `turns_fts` is queried). */
  ftsAliases: ReadonlySet<string>;
}

/**
 * Parse and validate a user/agent SQL query against all static read-only and safety rules.
 */
export function validateReadOnlySql(sql: string): ValidatedSql {
  if (typeof sql !== "string" || !sql.trim()) {
    throw new SqlGuardError("SQL_EMPTY", "SQL query must not be empty.");
  }
  if (utf8Bytes(sql) > MAX_SQL_LENGTH_BYTES) {
    throw new SqlGuardError(
      "SQL_TOO_LONG",
      `SQL query exceeds maximum length of ${MAX_SQL_LENGTH_BYTES} bytes.`,
    );
  }

  const rawTokens = tokenizeSql(sql);
  if (rawTokens.length === 0) {
    throw new SqlGuardError("SQL_EMPTY", "SQL query contains only whitespace or comments.");
  }

  let tokens = rawTokens;
  if (isPunct(tokens.at(-1), ";")) {
    tokens = tokens.slice(0, -1);
  }
  if (tokens.length === 0) {
    throw new SqlGuardError("SQL_EMPTY", "SQL query must not be empty.");
  }
  for (const tok of tokens) {
    if (isPunct(tok, ";")) {
      throw new SqlGuardError(
        "SQL_MULTI_STATEMENT",
        "Only a single SELECT statement is allowed; multiple statements (';') are forbidden.",
      );
    }
  }

  let parenDepth = 0;
  for (const tok of tokens) {
    if (isPunct(tok, "(")) parenDepth += 1;
    else if (isPunct(tok, ")")) {
      parenDepth -= 1;
      if (parenDepth < 0) {
        throw new SqlGuardError("SQL_SYNTAX", "Unexpected ')' in SQL query.");
      }
    }
  }
  if (parenDepth !== 0) {
    throw new SqlGuardError("SQL_SYNTAX", "Unbalanced parentheses in SQL query.");
  }

  if (!isWord(tokens[0], "SELECT") && !isWord(tokens[0], "WITH")) {
    throw new SqlGuardError(
      "SQL_NOT_SELECT",
      `Only read-only SELECT queries are allowed (got '${tokens[0]!.raw}').`,
    );
  }

  // Global keyword, function, RECURSIVE, and LIKE/GLOB pass.
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];

    if (tok.kind === "word") {
      if (tok.value === "RECURSIVE") {
        throw new SqlGuardError(
          "SQL_RECURSIVE_CTE",
          "Recursive CTEs (WITH RECURSIVE) are forbidden to prevent unbounded CPU/row loops.",
        );
      }
      if (FORBIDDEN_KEYWORDS.has(tok.value)) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_KEYWORD",
          `Keyword '${tok.value}' is not permitted in read-only queries.`,
        );
      }
      if (tok.value === "REPLACE" && !isPunct(next, "(")) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_KEYWORD",
          "Statement keyword 'REPLACE' is not permitted in read-only queries.",
        );
      }
      if (isPunct(next, "(") && isForbiddenFunction(tok.raw.toLowerCase())) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_FUNCTION",
          `Function '${tok.raw}' is not permitted in read-only queries.`,
        );
      }
      if (tok.value === "LIKE" || tok.value === "GLOB") {
        if (isPunct(next, "(")) {
          validateLikeOrGlobFunctionCall(tokens, i);
        } else {
          validateLikeOrGlobRhs(tokens, i);
        }
      }
      // Forbid SQLite's bare `expr [NOT] IN table_name` / `expr IN tvf(...)` shorthand
      // which bypasses FROM/JOIN allowlists and EXPLAIN alias tracking; require `IN (...)`.
      if (tok.value === "IN" && !isPunct(next, "(")) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_TABLE",
          "IN must be followed by a parenthesized value list or (SELECT ...) subquery; bare 'IN table_name' syntax is not permitted.",
        );
      }
    } else if (tok.kind === "quoted_id" && isPunct(next, "(")) {
      const fnLower = tok.value.toLowerCase();
      if (isForbiddenFunction(fnLower)) {
        throw new SqlGuardError(
          "SQL_FORBIDDEN_FUNCTION",
          `Function '${tok.value}' is not permitted in read-only queries.`,
        );
      }
      if (fnLower === "like" || fnLower === "glob") {
        validateLikeOrGlobFunctionCall(tokens, i);
      }
    }
  }

  // Scope-aware recursive query-block validation.
  const ctx: ValidationContext = {
    turnsAliases: new Set<string>(),
    ftsAliases: new Set<string>(),
  };
  validateQueryBlock(tokens, 0, tokens.length, new Set<string>(), ctx);

  return {
    normalizedSql: tokens.map((t) => t.raw).join(" "),
    turnsAliases: ctx.turnsAliases,
    ftsAliases: ctx.ftsAliases,
  };
}

interface ExplainPlanRow extends SqlRow {
  id?: unknown;
  parent?: unknown;
  detail?: unknown;
}

/**
 * Inspect SQLite `EXPLAIN QUERY PLAN` output lines and reject:
 * - Any `RECURSIVE STEP` plan node (defense-in-depth against recursive CTEs)
 * - Any unindexed full table scan OR transient `USING AUTOMATIC` index build on `turns`
 * - Any unconstrained full scan on `turns_fts` (including `ORDER BY rowid` bitmask plans like
 *   `VIRTUAL TABLE INDEX 64:` / `192:` that lack an explicit `MATCH` (`M`) or point-rowid (`=`) constraint)
 * - Any quadratic nested-loop full-scan join (`>= 2` multi-row `SCAN` / `USING AUTOMATIC` nodes
 *   under the same parent, including multi-row FTS5 `MATCH` scans)
 * - Any non-point-lookup `SCAN` / `USING AUTOMATIC` inside a `CORRELATED` subquery.
 */
export function assertSafeQueryPlan(
  planRows: readonly ExplainPlanRow[],
  validated: Pick<ValidatedSql, "turnsAliases" | "ftsAliases">,
): void {
  const scansByParent = new Map<number, string[]>();
  const correlatedNodeIds = new Set<number>();

  for (const row of planRows) {
    const detail = typeof row.detail === "string" ? row.detail.trim() : "";
    if (!detail) continue;

    const nodeId = typeof row.id === "number" ? row.id : undefined;
    const parentId = typeof row.parent === "number" ? row.parent : 0;

    // Track CORRELATED subquery subtrees so any full scan nested inside one is caught.
    if (/^CORRELATED\b/i.test(detail) || correlatedNodeIds.has(parentId)) {
      if (nodeId !== undefined) correlatedNodeIds.add(nodeId);
    }

    if (/\bRECURSIVE\s+STEP\b/i.test(detail)) {
      throw new SqlGuardError(
        "SQL_RECURSIVE_CTE",
        `Recursive query plans are not allowed (${detail}).`,
      );
    }

    const opMatch = /^(SCAN|SEARCH)\s+(\S+)/i.exec(detail);
    if (!opMatch) continue;

    const remainder = detail.slice(opMatch[0].length).trimStart();
    const aliasMatch = /^AS\s+(\S+)/i.exec(remainder);
    const op = opMatch[1]!.toUpperCase();
    const scannedTable = opMatch[2]!.replace(/^["'`[]|["'`\]]$/g, "").toLowerCase();
    const scannedAlias = aliasMatch?.[1]?.replace(/^["'`[]|["'`\]]$/g, "").toLowerCase();
    const tail = remainder.slice(aliasMatch?.[0].length ?? 0).trim();

    const isAutomaticIndex = /\bUSING\s+AUTOMATIC\b/i.test(tail);
    const usesRealIndex =
      !isAutomaticIndex &&
      /\bUSING\s+(?:COVERING\s+)?(?:INDEX|INTEGER\s+PRIMARY\s+KEY)\b/i.test(tail);

    const hitsTurns =
      scannedTable === "turns" ||
      validated.turnsAliases.has(scannedTable) ||
      (scannedAlias !== undefined && validated.turnsAliases.has(scannedAlias));

    // Reject both raw `SCAN turns` without an index AND `SEARCH turns USING AUTOMATIC ... INDEX`
    // (which performs a full unindexed scan of `turns` to build a transient index on the fly).
    if (hitsTurns && ((op === "SCAN" && !usesRealIndex) || isAutomaticIndex)) {
      throw new SqlGuardError(
        "SQL_FULL_TABLE_SCAN",
        `Unindexed full table scan on 'turns' is not allowed (${detail}). Filter by session_id or ts, join turns_fts with MATCH, or use search_sessions.`,
      );
    }

    const hitsFts =
      scannedTable === "turns_fts" ||
      validated.ftsAliases.has(scannedTable) ||
      (scannedAlias !== undefined && validated.ftsAliases.has(scannedAlias));
    const isPointVirtualLookup = hitsFts && /VIRTUAL\s+TABLE\s+INDEX\s+\d+:[^\s]*=/.test(tail);
    if (hitsFts && op === "SCAN") {
      // Fail closed: FTS5 encodes `ORDER BY rowid [ASC|DESC]` into the numeric index
      // bitmask (`VIRTUAL TABLE INDEX 64:` / `192:`) with nothing constrained after `:`,
      // whereas constrained `MATCH` / point-rowid lookups carry `M` or `=` in the constraint token.
      const constrainedFts = /VIRTUAL\s+TABLE\s+INDEX\s+\d+:[^\s]*(?:M|=)/.test(tail);
      if (!constrainedFts) {
        throw new SqlGuardError(
          "SQL_FULL_TABLE_SCAN",
          `Unconstrained full scan on 'turns_fts' is not allowed (${detail}). Add a WHERE turns_fts MATCH '...' predicate or use search_sessions.`,
        );
      }
    }

    // Any multi-row scan (non-point-lookup `SCAN` or transient `USING AUTOMATIC` build)
    // is forbidden inside a correlated subquery and cannot pair with another scan under
    // the same query-plan parent (quadratic O(N * M) nested loop).
    const isMultiRowScan = (op === "SCAN" && !isPointVirtualLookup) || isAutomaticIndex;
    if (isMultiRowScan) {
      if (correlatedNodeIds.has(parentId)) {
        throw new SqlGuardError(
          "SQL_CARTESIAN_JOIN",
          `Full table scan inside a correlated subquery is not allowed (${detail}). Use an indexed WHERE predicate or explicit indexed JOIN.`,
        );
      }

      const list = scansByParent.get(parentId) ?? [];
      list.push(detail);
      scansByParent.set(parentId, list);
      if (list.length >= 2) {
        throw new SqlGuardError(
          "SQL_CARTESIAN_JOIN",
          `Quadratic nested-loop full-scan join is not allowed (${list.join(" × ")}). Join on indexed keys (e.g. sessions.id = turns.session_id).`,
        );
      }
    }
  }
}

function truncateStringToBytes(value: string, maxBytes: number): string {
  const marker = "…[truncated]";
  const markerBytes = utf8Bytes(marker);
  if (maxBytes <= markerBytes) return "";
  const budget = maxBytes - markerBytes;
  if (utf8Bytes(value) <= maxBytes) return value;

  let lo = 0;
  let hi = value.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(value.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const lastCode = value.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  }
  return `${value.slice(0, end)}${marker}`;
}

function normalizeRowBlobs(
  row: SqlRow,
  maxBlobBytes: number,
): { row: SqlRow; blobTruncated: boolean } {
  let blobTruncated = false;
  let mutated = false;
  const copy: SqlRow = {};
  for (const [k, v] of Object.entries(row)) {
    const bytes =
      v instanceof Uint8Array
        ? v
        : v instanceof ArrayBuffer
          ? new Uint8Array(v)
          : ArrayBuffer.isView(v)
            ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
            : null;
    if (!bytes) {
      copy[k] = v;
      continue;
    }
    mutated = true;
    if (bytes.byteLength > maxBlobBytes) {
      copy[k] = `[blob ${bytes.byteLength} bytes …truncated]`;
      blobTruncated = true;
    } else {
      let hex = "0x";
      for (let i = 0; i < bytes.byteLength; i++) {
        hex += bytes[i]!.toString(16).padStart(2, "0");
      }
      copy[k] = hex;
    }
  }
  return { row: mutated ? copy : row, blobTruncated };
}

function shrinkOversizedRow(row: SqlRow, maxBytes: number): SqlRow {
  for (const fieldBudget of [32_768, 8_192, 2_048, 512, 128, 32]) {
    const copy: SqlRow = {};
    for (const [k, v] of Object.entries(row)) {
      copy[k] = typeof v === "string" ? truncateStringToBytes(v, fieldBudget) : v;
    }
    if (utf8Bytes(JSON.stringify(copy)) + 2 <= maxBytes) {
      return copy;
    }
  }
  return {};
}

function clampPositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.floor(value), max));
}

export interface ExecuteGuardedSqlOptions {
  /** Maximum rows returned (clamped to `1..MAX_SQL_ROWS = 200`). */
  maxRows?: number;
  /** Maximum serialized JSON UTF-8 bytes returned (clamped to `256..MAX_SQL_OUTPUT_BYTES = 65536`). */
  maxOutputBytes?: number;
  /** Optional hourly rowsRead budget tracker. */
  budget?: RowsReadBudget;
  /** Bucket key for hourly budget (e.g. `member_id ?? "default"`). */
  budgetKey?: string;
  /** Clock override for deterministic testing. */
  nowMs?: number;
}

export interface GuardedSqlResult {
  rows: SqlRow[];
  columns: string[];
  rowCount: number;
  rowsRead: number;
  truncated: boolean;
  truncationReason: "row_cap" | "byte_cap" | null;
  outputBytes: number;
  plan: string[];
}

/**
 * Validate, EXPLAIN-check, execute (with LIMIT 200 + 64 KiB output cap), and
 * account `rowsRead` against the optional hourly budget.
 */
export function executeGuardedSql(
  db: SqlDb,
  sql: string,
  options: ExecuteGuardedSqlOptions = {},
): GuardedSqlResult {
  const maxRows = clampPositiveInt(options.maxRows, MAX_SQL_ROWS, 1, MAX_SQL_ROWS);
  const maxOutputBytes = clampPositiveInt(
    options.maxOutputBytes,
    MAX_SQL_OUTPUT_BYTES,
    256,
    MAX_SQL_OUTPUT_BYTES,
  );
  const nowMs = options.nowMs ?? Date.now();
  const budgetKey = options.budgetKey ?? "default";

  // Layer 1: Pre-flight budget check (never touch SQLite if already over budget).
  options.budget?.check(budgetKey, nowMs);

  // Layer 2: Scope-aware static read-only AST & safety validation.
  const validated = validateReadOnlySql(sql);
  const wrappedSql = `SELECT * FROM (${validated.normalizedSql}) AS __librarian_q LIMIT ${maxRows + 1}`;

  // Layer 3: EXPLAIN QUERY PLAN check against real SQLite planner.
  let explainRes: { rows: ExplainPlanRow[]; rowsRead: number };
  try {
    explainRes = db.queryReadOnly<ExplainPlanRow>(`EXPLAIN QUERY PLAN ${wrappedSql}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SqlGuardError("SQL_EXECUTION_ERROR", `SQLite query error: ${msg}`);
  }
  const plan = explainRes.rows
    .map((r) => (typeof r.detail === "string" ? r.detail.trim() : ""))
    .filter(Boolean);
  assertSafeQueryPlan(explainRes.rows, validated);

  // Layer 4: Execute strictly on read-only path and record actual query rowsRead.
  let queryRes: { rows: SqlRow[]; rowsRead: number };
  try {
    queryRes = db.queryReadOnly<SqlRow>(wrappedSql);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SqlGuardError("SQL_EXECUTION_ERROR", `SQLite execution error: ${msg}`);
  }

  const totalRowsRead = queryRes.rowsRead || 0;
  options.budget?.record(budgetKey, totalRowsRead, nowMs);

  let truncated = false;
  let truncationReason: "row_cap" | "byte_cap" | null = null;

  let candidateRows = queryRes.rows;
  if (candidateRows.length > maxRows) {
    candidateRows = candidateRows.slice(0, maxRows);
    truncated = true;
    truncationReason = "row_cap";
  }

  const maxBlobBytes = Math.floor(maxOutputBytes / 2);
  const keptRows: SqlRow[] = [];
  let outputBytes = 2; // `[]`
  for (const rawRow of candidateRows) {
    const { row, blobTruncated } = normalizeRowBlobs(rawRow, maxBlobBytes);
    if (blobTruncated) {
      truncated = true;
      truncationReason = "byte_cap";
    }
    const serialized = JSON.stringify(row);
    const rowBytes = utf8Bytes(serialized);
    const commaBytes = keptRows.length > 0 ? 1 : 0;

    if (outputBytes + commaBytes + rowBytes <= maxOutputBytes) {
      keptRows.push(row);
      outputBytes += commaBytes + rowBytes;
      continue;
    }

    if (keptRows.length === 0) {
      const shrunk = shrinkOversizedRow(row, maxOutputBytes);
      const shrunkBytes = utf8Bytes(JSON.stringify(shrunk));
      keptRows.push(shrunk);
      outputBytes = 2 + shrunkBytes;
    }
    truncated = true;
    truncationReason = "byte_cap";
    break;
  }

  const columns = keptRows.length > 0 ? Object.keys(keptRows[0]!) : [];

  return {
    rows: keptRows,
    columns,
    rowCount: keptRows.length,
    rowsRead: totalRowsRead,
    truncated,
    truncationReason,
    outputBytes,
    plan,
  };
}
