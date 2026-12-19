// The 4 read-only L2 retrieval primitives (spec §8.1):
//   1. `listSessions`   — browse/count sessions without text search
//   2. `searchSessions` — FTS5 + exact `instr()` search across turns, tools, titles/summaries
//   3. `readSession`    — batched verbatim turn windows (max 5) + `mode: "resume"`
//   4. `querySessions`  — read-only SQLite SQL escape hatch via `sql-guard`
//
// Pure Web-Standard TypeScript (zero `node:*` imports); runs identically on
// Node (`node:sqlite` with `readOnly: true`) and Cloudflare `workerd` DO SQLite.

import type { SqlDb, SqlParam, SqlRow } from "./db/types.js";
import { recordMcpEvent, type McpCallerContext, type McpToolName } from "./mcp-events.js";
import {
  executeGuardedSql,
  SqlGuardError,
  type GuardedSqlResult,
  type RowsReadBudget,
} from "./sql-guard.js";

export const DEFAULT_LIST_LIMIT = 15;
export const MAX_LIST_LIMIT = 100;
export const DEFAULT_SEARCH_LIMIT = 15;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_SEARCH_QUERY_CHARS = 500;
export const MAX_CONTEXT_TURNS = 3;
export const MAX_CONTEXT_TURN_CHARS = 400;
export const MAX_READ_BATCH = 5;
export const DEFAULT_READ_MAX_CHARS = 25_000;
export const MAX_READ_ITEM_CHARS = 60_000;
export const MAX_READ_BATCH_CHARS = 120_000;
export const DEFAULT_AROUND_WINDOW = 6;
export const MAX_AROUND_WINDOW = 40;
export const MAX_WINDOW_TURNS = 100;

export class RetrievalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RetrievalError";
    this.code = code;
  }
}

export interface RetrievalExecutionOptions {
  caller?: McpCallerContext | undefined;
  /** Disable `mcp_events` telemetry recording (e.g. for web UI internal reads). Default `true`. */
  recordTelemetry?: boolean | undefined;
  /** Optional hourly SQL rowsRead budget enforced on `querySessions` and `searchSessions(mode="exact")`. */
  sqlBudget?: RowsReadBudget | undefined;
  /** Optional clock override for deterministic duration / timestamps. */
  nowMs?: number | undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(Math.floor(value), max));
}

function cleanFilter(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeDateBound(value: unknown, edge: "lower" | "upper"): string | null {
  const s = cleanFilter(value);
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return edge === "lower" ? `${s}T00:00:00.000Z` : `${s}T23:59:59.999Z`;
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return s;
}

function truncateExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractExactSnippet(text: string, query: string, radius = 140): string {
  const idx = text.indexOf(query);
  if (idx === -1) return truncateExcerpt(text, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + query.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, idx)}«${text.slice(idx, idx + query.length)}»${text.slice(idx + query.length, end)}${suffix}`;
}

function elapsedMs(startMs: number, options: RetrievalExecutionOptions): number {
  if (options.nowMs !== undefined) return 0;
  return Math.max(0, Date.now() - startMs);
}

function effectiveCaller(options: RetrievalExecutionOptions): McpCallerContext {
  return {
    ...options.caller,
    nowMs: options.nowMs ?? options.caller?.nowMs,
  };
}

function maybeRecordTelemetry(
  db: SqlDb,
  options: RetrievalExecutionOptions,
  event: {
    tool: McpToolName;
    mode: string;
    ok: boolean;
    errorCode?: string | undefined;
    rowsReturned?: number | undefined;
    rowsRead?: number | undefined;
    startMs: number;
  },
): void {
  if (options.recordTelemetry === false) return;
  recordMcpEvent(db, {
    tool: event.tool,
    mode: event.mode,
    ok: event.ok,
    errorCode: event.errorCode,
    rowsReturned: event.rowsReturned,
    rowsRead: event.rowsRead,
    durationMs: elapsedMs(event.startMs, options),
    caller: effectiveCaller(options),
  });
}

interface CommonSessionFilters {
  from?: string | undefined;
  to?: string | undefined;
  project?: string | undefined;
  harness?: string | undefined;
  machine?: string | undefined;
  member_id?: string | undefined;
}

function appendSessionFilters(
  where: string[],
  params: SqlParam[],
  filters: CommonSessionFilters,
  timeColumn: string,
): { from: string | null; to: string | null } {
  const from = normalizeDateBound(filters.from, "lower");
  if (from) {
    where.push(`${timeColumn} >= ?`);
    params.push(from);
  }
  const to = normalizeDateBound(filters.to, "upper");
  if (to) {
    where.push(`${timeColumn} <= ?`);
    params.push(to);
  }
  const project = cleanFilter(filters.project);
  if (project) {
    where.push("s.project = ?");
    params.push(project);
  }
  const harness = cleanFilter(filters.harness)?.toLowerCase();
  if (harness) {
    where.push("s.harness = ?");
    params.push(harness);
  }
  const machine = cleanFilter(filters.machine);
  if (machine) {
    where.push("s.machine = ?");
    params.push(machine);
  }
  const memberId = cleanFilter(filters.member_id);
  if (memberId) {
    where.push("s.member_id = ?");
    params.push(memberId);
  }
  return { from, to };
}

// ---------------------------------------------------------------------------
// 1. list_sessions
// ---------------------------------------------------------------------------

export interface ListSessionsInput extends CommonSessionFilters {
  scope?: "documents" | undefined;
  sort?: "newest" | "oldest" | undefined;
  count_only?: boolean | undefined;
  has_failed_tools?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface SessionSummaryItem {
  session_id: string;
  started_at: string;
  ended_at: string | null;
  harness: string;
  project: string | null;
  machine: string | null;
  member_id: string | null;
  turn_count: number;
  last_seq: number;
  has_compaction: boolean;
  total_tokens: number;
  title: string | null;
  summary: string | null;
  source: string;
}

export interface ListSessionsResult {
  total_count: number;
  returned: number;
  offset: number;
  has_more: boolean;
  sessions: SessionSummaryItem[];
}

export function listSessions(
  db: SqlDb,
  input: ListSessionsInput = {},
  options: RetrievalExecutionOptions = {},
): ListSessionsResult {
  const startMs = Date.now();
  const limit = clampInt(input.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  const offset = clampInt(input.offset, 0, 0, 100_000);
  const sortOrder = input.sort === "oldest" ? "ASC" : "DESC";
  const countOnly = input.count_only === true;

  const where: string[] = [
    input.scope === "documents" ? "s.source = 'document'" : "s.source <> 'document'",
  ];
  const params: SqlParam[] = [];
  appendSessionFilters(where, params, input, "s.started_at");
  if (input.has_failed_tools === true) {
    where.push(
      "EXISTS (SELECT 1 FROM turns t WHERE t.session_id = s.id AND t.role = 'tool' AND t.tool_ok = 0)",
    );
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  let totalRowsRead = 0;

  const countQuery = db.queryReadOnly<{ cnt: number }>(
    `SELECT count(*) AS cnt FROM sessions s ${whereSql}`,
    params,
  );
  totalRowsRead += countQuery.rowsRead;
  const totalCount = countQuery.rows[0]?.cnt ?? 0;

  if (countOnly) {
    maybeRecordTelemetry(db, options, {
      tool: "list_sessions",
      mode: "count",
      ok: true,
      rowsReturned: 0,
      rowsRead: totalRowsRead,
      startMs,
    });
    return {
      total_count: totalCount,
      returned: 0,
      offset: 0,
      has_more: false,
      sessions: [],
    };
  }

  interface RawSessionRow extends SqlRow {
    id: string;
    started_at: string;
    ended_at: string | null;
    harness: string;
    project: string | null;
    machine: string | null;
    member_id: string | null;
    turn_count: number;
    last_seq: number;
    last_compaction_seq: number | null;
    first_prompt: string | null;
    title: string | null;
    summary: string | null;
    source: string;
    total_tokens: number;
  }

  const pageQuery = db.queryReadOnly<RawSessionRow>(
    `SELECT
       s.id,
       s.started_at,
       s.ended_at,
       s.harness,
       s.project,
       s.machine,
       s.member_id,
       s.turn_count,
       s.last_seq,
       s.last_compaction_seq,
       s.first_prompt,
       s.title,
       s.summary,
       s.source,
       (
         SELECT COALESCE(SUM(u.input_uncached + u.cache_read + u.cache_write + u.output + u.reasoning), 0)
         FROM usage_events u
         WHERE u.session_id = s.id
       ) AS total_tokens
     FROM sessions s
     ${whereSql}
     ORDER BY s.started_at ${sortOrder}, s.id ${sortOrder}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  totalRowsRead += pageQuery.rowsRead;

  const sessions: SessionSummaryItem[] = pageQuery.rows.map((r) => ({
    session_id: r.id,
    started_at: r.started_at,
    ended_at: r.ended_at,
    harness: r.harness,
    project: r.project,
    machine: r.machine,
    member_id: r.member_id,
    turn_count: r.turn_count,
    last_seq: r.last_seq,
    has_compaction: r.last_compaction_seq !== null,
    total_tokens: r.total_tokens ?? 0,
    title: r.title ?? r.first_prompt ?? null,
    summary: r.summary ?? null,
    source: r.source,
  }));

  maybeRecordTelemetry(db, options, {
    tool: "list_sessions",
    mode: "list",
    ok: true,
    rowsReturned: sessions.length,
    rowsRead: totalRowsRead,
    startMs,
  });

  return {
    total_count: totalCount,
    returned: sessions.length,
    offset,
    has_more: offset + sessions.length < totalCount,
    sessions,
  };
}

// ---------------------------------------------------------------------------
// 2. search_sessions
// ---------------------------------------------------------------------------

export interface SearchSessionsInput extends CommonSessionFilters {
  query: string;
  scope?: "all" | "turns" | "tools" | "documents" | undefined;
  mode?: "fts" | "exact" | undefined;
  session_id?: string | undefined;
  tool_ok?: boolean | undefined;
  context_turns?: number | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface ContextTurnItem {
  seq: number;
  role: string;
  ts: string;
  text: string;
  tool_name: string | null;
  tool_ok: number | null;
}

export interface SearchMatchItem {
  session_id: string;
  seq: number;
  role: string;
  ts: string;
  project: string | null;
  harness: string;
  machine: string | null;
  title: string | null;
  tool_name: string | null;
  tool_ok: number | null;
  snippet: string;
  match_source: "turn" | "session_meta";
  context_before?: ContextTurnItem[] | undefined;
  context_after?: ContextTurnItem[] | undefined;
}

export interface SearchSessionsResult {
  mode: "fts" | "exact";
  scope: "all" | "turns" | "tools" | "documents";
  total_matches: number;
  returned: number;
  offset: number;
  has_more: boolean;
  matches: SearchMatchItem[];
}

function isFtsSyntaxErrorMessage(msg: string): boolean {
  return /fts5:|malformed match|no such column|syntax error|unterminated string|unknown special query/i.test(
    msg,
  );
}

/**
 * Build a lightweight boolean predicate over `lower(title || ' ' || summary)`
 * that honours FTS5 `OR` disjunctions and `NOT <term>` exclusions (e.g.
 * `kestrel OR falcon` matches either word; `kestrel NOT noise` requires
 * `kestrel` and excludes `noise`).
 */
function buildMetaQueryPredicate(
  rawQuery: string,
  mode: "fts" | "exact",
): { sql: string; params: SqlParam[] } | null {
  if (mode === "exact") {
    return {
      sql: "(instr(COALESCE(s.title, ''), ?) > 0 OR instr(COALESCE(s.summary, ''), ?) > 0)",
      params: [rawQuery, rawQuery],
    };
  }

  const orBranches = rawQuery
    .split(/\bOR\b/i)
    .map((branch) => branch.trim())
    .filter(Boolean)
    .slice(0, 6);

  const branchSqls: string[] = [];
  const params: SqlParam[] = [];
  const haystack = "lower(COALESCE(s.title, '') || ' ' || COALESCE(s.summary, ''))";

  for (const branch of orBranches) {
    const tokens = branch
      .replace(/["'*()]/g, " ")
      .split(/\s+/)
      .map((w) => w.trim())
      .filter(Boolean);

    const includes: string[] = [];
    const excludes: string[] = [];
    let negateNext = false;

    for (const tok of tokens) {
      if (/^NOT$/i.test(tok)) {
        negateNext = true;
        continue;
      }
      if (/^(?:AND|NEAR)$/i.test(tok)) continue;
      if (tok.length < 2) {
        negateNext = false;
        continue;
      }
      if (negateNext) {
        excludes.push(tok.toLowerCase());
        negateNext = false;
      } else {
        includes.push(tok.toLowerCase());
      }
    }

    if (includes.length === 0) continue;
    const parts: string[] = [];
    for (const kw of includes.slice(0, 6)) {
      parts.push(`instr(${haystack}, ?) > 0`);
      params.push(kw);
    }
    for (const ex of excludes.slice(0, 4)) {
      parts.push(`instr(${haystack}, ?) = 0`);
      params.push(ex);
    }
    branchSqls.push(`(${parts.join(" AND ")})`);
  }

  if (branchSqls.length === 0) return null;
  return { sql: `(${branchSqls.join(" OR ")})`, params };
}

export function searchSessions(
  db: SqlDb,
  input: SearchSessionsInput,
  options: RetrievalExecutionOptions = {},
): SearchSessionsResult {
  const startMs = Date.now();
  const mode: "fts" | "exact" = input.mode === "exact" ? "exact" : "fts";
  const scope: "all" | "turns" | "tools" | "documents" =
    input.scope === "turns" || input.scope === "tools" || input.scope === "documents"
      ? input.scope
      : "all";
  const limit = clampInt(input.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const offset = clampInt(input.offset, 0, 0, 100_000);
  const contextTurns = clampInt(input.context_turns, 1, 0, MAX_CONTEXT_TURNS);
  const caller = effectiveCaller(options);
  const budgetKey = cleanFilter(caller.memberId) ?? "default";

  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || query.length > MAX_SEARCH_QUERY_CHARS) {
    const err = new RetrievalError(
      "INVALID_INPUT",
      query
        ? `query must be at most ${MAX_SEARCH_QUERY_CHARS} characters.`
        : "query must be a non-empty string.",
    );
    maybeRecordTelemetry(db, options, {
      tool: "search_sessions",
      mode,
      ok: false,
      errorCode: err.code,
      startMs,
    });
    throw err;
  }

  // Enforce hourly `rowsRead` budget on `mode: "exact"` scans (which use `instr()` over turns).
  if (mode === "exact" && options.sqlBudget) {
    try {
      options.sqlBudget.check(budgetKey, caller.nowMs);
    } catch (err) {
      const code = err instanceof SqlGuardError ? err.code : "ROW_BUDGET";
      maybeRecordTelemetry(db, options, {
        tool: "search_sessions",
        mode,
        ok: false,
        errorCode: code,
        startMs,
      });
      throw err;
    }
  }

  const where: string[] = [];
  const filterParams: SqlParam[] = [];

  if (scope === "documents") {
    where.push("s.source = 'document'");
  } else if (scope === "tools") {
    where.push("t.role = 'tool'");
  } else if (scope === "turns") {
    where.push("s.source <> 'document' AND t.role IN ('user', 'assistant')");
  }
  if (input.tool_ok === true) {
    where.push("t.tool_ok = 1");
  } else if (input.tool_ok === false) {
    where.push("t.tool_ok = 0");
  }

  const sessionId = cleanFilter(input.session_id);
  if (sessionId) {
    where.push("t.session_id = ?");
    filterParams.push(sessionId);
  }
  const { from, to } = appendSessionFilters(where, filterParams, input, "t.ts");

  const filterClause = where.length > 0 ? `AND ${where.join(" AND ")}` : "";
  let totalRowsRead = 0;

  interface RawSearchRow extends SqlRow {
    session_id: string;
    seq: number;
    role: string;
    ts: string;
    project: string | null;
    harness: string;
    machine: string | null;
    title: string | null;
    first_prompt: string | null;
    tool_name: string | null;
    tool_ok: number | null;
    snippet?: string;
    text?: string;
  }

  let turnTotal: number;
  let turnRows: RawSearchRow[] = [];
  let metaTotal = 0;
  const metaMatches: SearchMatchItem[] = [];

  try {
    if (mode === "fts") {
      const countRes = db.queryReadOnly<{ cnt: number }>(
        `SELECT count(*) AS cnt
         FROM turns_fts
         JOIN turns t ON t.id = turns_fts.rowid
         JOIN sessions s ON s.id = t.session_id
         WHERE turns_fts MATCH ? ${filterClause}`,
        [query, ...filterParams],
      );
      totalRowsRead += countRes.rowsRead;
      turnTotal = countRes.rows[0]?.cnt ?? 0;

      if (turnTotal > 0 && offset < turnTotal) {
        const rowsRes = db.queryReadOnly<RawSearchRow>(
          `SELECT
             t.session_id,
             t.seq,
             t.role,
             t.ts,
             s.project,
             s.harness,
             s.machine,
             s.title,
             s.first_prompt,
             t.tool_name,
             t.tool_ok,
             snippet(turns_fts, 0, '«', '»', '…', 24) AS snippet
           FROM turns_fts
           JOIN turns t ON t.id = turns_fts.rowid
           JOIN sessions s ON s.id = t.session_id
           WHERE turns_fts MATCH ? ${filterClause}
           ORDER BY bm25(turns_fts), t.ts DESC
           LIMIT ? OFFSET ?`,
          [query, ...filterParams, limit, offset],
        );
        totalRowsRead += rowsRes.rowsRead;
        turnRows = rowsRes.rows;
      }
    } else {
      const countRes = db.queryReadOnly<{ cnt: number }>(
        `SELECT count(*) AS cnt
         FROM turns t
         JOIN sessions s ON s.id = t.session_id
         WHERE instr(t.text, ?) > 0 ${filterClause}`,
        [query, ...filterParams],
      );
      totalRowsRead += countRes.rowsRead;
      turnTotal = countRes.rows[0]?.cnt ?? 0;

      if (turnTotal > 0 && offset < turnTotal) {
        const rowsRes = db.queryReadOnly<RawSearchRow>(
          `SELECT
             t.session_id,
             t.seq,
             t.role,
             t.ts,
             s.project,
             s.harness,
             s.machine,
             s.title,
             s.first_prompt,
             t.tool_name,
             t.tool_ok,
             t.text
           FROM turns t
           JOIN sessions s ON s.id = t.session_id
           WHERE instr(t.text, ?) > 0 ${filterClause}
           ORDER BY t.ts DESC, t.seq DESC
           LIMIT ? OFFSET ?`,
          [query, ...filterParams, limit, offset],
        );
        totalRowsRead += rowsRes.rowsRead;
        turnRows = rowsRes.rows;
      }
    }

    // When `scope === "all"` and `tool_ok` is unset, also match session titles & summaries
    // (using non-correlated `NOT IN` when `turnTotal > 0` so FTS5 is evaluated once, not per session).
    if ((scope === "all" || scope === "documents") && input.tool_ok === undefined) {
      const metaPred = buildMetaQueryPredicate(query, mode);
      if (metaPred) {
        const metaWhere: string[] = [metaPred.sql];
        if (scope === "documents") metaWhere.push("s.source = 'document'");
        const metaParams: SqlParam[] = [...metaPred.params];

        if (sessionId) {
          metaWhere.push("s.id = ?");
          metaParams.push(sessionId);
        }
        appendSessionFilters(metaWhere, metaParams, input, "s.started_at");

        // Only add exclusion subquery if any turns actually matched (avoids wasted scans and
        // preserves matching `t.ts` date bounds so turns outside [from, to] never hide title matches).
        if (turnTotal > 0) {
          const turnTimeClauses: string[] = [];
          const turnTimeParams: SqlParam[] = [];
          if (from) {
            turnTimeClauses.push("t.ts >= ?");
            turnTimeParams.push(from);
          }
          if (to) {
            turnTimeClauses.push("t.ts <= ?");
            turnTimeParams.push(to);
          }
          const turnTimeSql =
            turnTimeClauses.length > 0 ? `AND ${turnTimeClauses.join(" AND ")}` : "";

          if (mode === "fts") {
            metaWhere.push(
              `s.id NOT IN (
                 SELECT t.session_id
                 FROM turns_fts f
                 JOIN turns t ON t.id = f.rowid
                 WHERE turns_fts MATCH ? ${turnTimeSql}
               )`,
            );
            metaParams.push(query, ...turnTimeParams);
          } else {
            metaWhere.push(
              `s.id NOT IN (
                 SELECT t.session_id
                 FROM turns t
                 WHERE instr(t.text, ?) > 0 ${turnTimeSql}
               )`,
            );
            metaParams.push(query, ...turnTimeParams);
          }
        }

        const metaWhereSql = `WHERE ${metaWhere.join(" AND ")}`;
        const metaCountRes = db.queryReadOnly<{ cnt: number }>(
          `SELECT count(*) AS cnt FROM sessions s ${metaWhereSql}`,
          metaParams,
        );
        totalRowsRead += metaCountRes.rowsRead;
        metaTotal = metaCountRes.rows[0]?.cnt ?? 0;

        const remainingSlots = limit - turnRows.length;
        if (metaTotal > 0 && remainingSlots > 0) {
          const metaOffset = Math.max(0, offset - turnTotal);
          if (metaOffset < metaTotal) {
            interface MetaSessionRow extends SqlRow {
              id: string;
              started_at: string;
              project: string | null;
              harness: string;
              machine: string | null;
              title: string | null;
              summary: string | null;
              first_prompt: string | null;
            }
            const metaRows = db.queryReadOnly<MetaSessionRow>(
              `SELECT s.id, s.started_at, s.project, s.harness, s.machine, s.title, s.summary, s.first_prompt
               FROM sessions s
               ${metaWhereSql}
               ORDER BY s.started_at DESC
               LIMIT ? OFFSET ?`,
              [...metaParams, remainingSlots, metaOffset],
            );
            totalRowsRead += metaRows.rowsRead;
            for (const ms of metaRows.rows) {
              const combined = [ms.title, ms.summary].filter(Boolean).join(" — ");
              metaMatches.push({
                session_id: ms.id,
                seq: 0,
                role: "session",
                ts: ms.started_at,
                project: ms.project,
                harness: ms.harness,
                machine: ms.machine,
                title: ms.title ?? ms.first_prompt ?? null,
                tool_name: null,
                tool_ok: null,
                snippet: truncateExcerpt(combined, 300),
                match_source: "session_meta",
              });
            }
          }
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = mode === "fts" && isFtsSyntaxErrorMessage(msg) ? "FTS_SYNTAX" : "SEARCH_ERROR";
    const friendly =
      code === "FTS_SYNTAX"
        ? `Invalid FTS5 syntax (${msg}). Wrap special characters/paths in double quotes (e.g. "foo:bar") or use mode: "exact".`
        : `Search failed: ${msg}`;
    maybeRecordTelemetry(db, options, {
      tool: "search_sessions",
      mode,
      ok: false,
      errorCode: code,
      rowsRead: totalRowsRead,
      startMs,
    });
    throw new RetrievalError(code, friendly);
  }

  const matches: SearchMatchItem[] = turnRows.map((r) => {
    const snippet =
      mode === "fts"
        ? (r.snippet ?? "")
        : extractExactSnippet(typeof r.text === "string" ? r.text : "", query);
    return {
      session_id: r.session_id,
      seq: r.seq,
      role: r.role,
      ts: r.ts,
      project: r.project,
      harness: r.harness,
      machine: r.machine,
      title: r.title ?? r.first_prompt ?? null,
      tool_name: r.tool_name,
      tool_ok: r.tool_ok,
      snippet,
      match_source: "turn",
    };
  });

  if (contextTurns > 0 && matches.length > 0) {
    for (const match of matches) {
      const lowSeq = Math.max(1, match.seq - contextTurns);
      const highSeq = match.seq + contextTurns;
      const ctxRes = db.queryReadOnly<ContextTurnItem & SqlRow>(
        `SELECT seq, role, ts, text, tool_name, tool_ok
         FROM turns
         WHERE session_id = ? AND seq BETWEEN ? AND ? AND seq != ?
         ORDER BY seq ASC`,
        [match.session_id, lowSeq, highSeq, match.seq],
      );
      totalRowsRead += ctxRes.rowsRead;
      const before: ContextTurnItem[] = [];
      const after: ContextTurnItem[] = [];
      for (const ct of ctxRes.rows) {
        const trimmed: ContextTurnItem = {
          seq: ct.seq,
          role: ct.role,
          ts: ct.ts,
          text: truncateExcerpt(ct.text, MAX_CONTEXT_TURN_CHARS),
          tool_name: ct.tool_name,
          tool_ok: ct.tool_ok,
        };
        if (ct.seq < match.seq) before.push(trimmed);
        else after.push(trimmed);
      }
      if (before.length > 0) match.context_before = before;
      if (after.length > 0) match.context_after = after;
    }
  }

  matches.push(...metaMatches);
  const totalMatches = turnTotal + metaTotal;

  if (mode === "exact" && options.sqlBudget) {
    options.sqlBudget.record(budgetKey, totalRowsRead, caller.nowMs);
  }

  maybeRecordTelemetry(db, options, {
    tool: "search_sessions",
    mode,
    ok: true,
    rowsReturned: matches.length,
    rowsRead: totalRowsRead,
    startMs,
  });

  return {
    mode,
    scope,
    total_matches: totalMatches,
    returned: matches.length,
    offset,
    has_more: offset + matches.length < totalMatches,
    matches,
  };
}

// ---------------------------------------------------------------------------
// 3. read_session (batched window + mode: "resume")
// ---------------------------------------------------------------------------

export interface ReadSessionRequestItem {
  session_id: string;
  mode?: "window" | "resume" | undefined;
  from_seq?: number | undefined;
  to_seq?: number | undefined;
  around_seq?: number | undefined;
  window?: number | undefined;
  max_chars?: number | undefined;
}

export interface ReadSessionInput {
  reads: readonly ReadSessionRequestItem[];
}

export interface SessionTurnRecord {
  seq: number;
  role: string;
  ts: string;
  text: string;
  tool_name: string | null;
  tool_ok: number | null;
}

export interface ReadSessionItemResult {
  session_id: string;
  found: boolean;
  mode: "window" | "resume";
  resumed_from?: "compaction" | "tail" | "full" | undefined;
  session?: {
    harness: string;
    project: string | null;
    machine: string | null;
    started_at: string;
    ended_at: string | null;
    turn_count: number;
    last_seq: number;
    last_compaction_seq: number | null;
    title: string | null;
    summary: string | null;
  };
  opening_prompts?: SessionTurnRecord[] | undefined;
  turns: SessionTurnRecord[];
  truncated: boolean;
  has_more: boolean;
  next_seq: number | null;
}

export interface ReadSessionResult {
  reads: ReadSessionItemResult[];
}

interface SessionMetaRow extends SqlRow {
  id: string;
  harness: string;
  project: string | null;
  machine: string | null;
  started_at: string;
  ended_at: string | null;
  turn_count: number;
  last_seq: number;
  last_compaction_seq: number | null;
  first_prompt: string | null;
  title: string | null;
  summary: string | null;
}

function fitTurnsFromStart(
  turns: readonly SessionTurnRecord[],
  budgetChars: number,
): { kept: SessionTurnRecord[]; truncated: boolean; charsUsed: number } {
  if (budgetChars <= 0 || turns.length === 0) {
    return { kept: [], truncated: turns.length > 0, charsUsed: 0 };
  }
  const kept: SessionTurnRecord[] = [];
  let charsUsed = 0;
  let truncated = false;

  for (const t of turns) {
    const cost = t.text.length + 64;
    if (kept.length > 0 && charsUsed + cost > budgetChars) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && cost > budgetChars) {
      kept.push({ ...t, text: truncateExcerpt(t.text, Math.max(64, budgetChars - 64)) });
      charsUsed += budgetChars;
      truncated = true;
      break;
    }
    kept.push(t);
    charsUsed += cost;
  }

  return { kept, truncated, charsUsed };
}

function fitTurnsFromEnd(
  turns: readonly SessionTurnRecord[],
  budgetChars: number,
): { kept: SessionTurnRecord[]; truncated: boolean; charsUsed: number } {
  const reversed = [...turns].reverse();
  const res = fitTurnsFromStart(reversed, budgetChars);
  res.kept.reverse();
  return res;
}

export function readSession(
  db: SqlDb,
  input: ReadSessionInput,
  options: RetrievalExecutionOptions = {},
): ReadSessionResult {
  const startMs = Date.now();
  if (!input || !Array.isArray(input.reads) || input.reads.length === 0) {
    const err = new RetrievalError("INVALID_INPUT", "reads must be a non-empty array.");
    maybeRecordTelemetry(db, options, {
      tool: "read_session",
      mode: "window",
      ok: false,
      errorCode: err.code,
      startMs,
    });
    throw err;
  }
  if (input.reads.length > MAX_READ_BATCH) {
    const err = new RetrievalError(
      "INVALID_INPUT",
      `At most ${MAX_READ_BATCH} session reads are allowed per call.`,
    );
    maybeRecordTelemetry(db, options, {
      tool: "read_session",
      mode: "window",
      ok: false,
      errorCode: err.code,
      startMs,
    });
    throw err;
  }

  // Validate all batch entries up front before issuing any DB queries.
  const anyResume = input.reads.some((r) => r?.mode === "resume");
  const normalizedReads = input.reads.map((req) => {
    const sid = cleanFilter(req?.session_id);
    if (!sid) {
      const err = new RetrievalError(
        "INVALID_INPUT",
        "Each read entry requires a non-empty session_id.",
      );
      maybeRecordTelemetry(db, options, {
        tool: "read_session",
        mode: anyResume ? "resume" : "window",
        ok: false,
        errorCode: err.code,
        startMs,
      });
      throw err;
    }
    return {
      ...req,
      session_id: sid,
      mode: (req.mode === "resume" ? "resume" : "window") as "window" | "resume",
    };
  });

  let totalRowsRead = 0;
  let totalTurnsReturned = 0;
  let remainingBatchChars = MAX_READ_BATCH_CHARS;
  const results: ReadSessionItemResult[] = [];

  for (const req of normalizedReads) {
    const requestedMax = clampInt(
      req.max_chars,
      req.session_id.startsWith("v1-vault:") ? MAX_READ_ITEM_CHARS : DEFAULT_READ_MAX_CHARS,
      500,
      MAX_READ_ITEM_CHARS,
    );
    const itemBudget = Math.min(requestedMax, remainingBatchChars);

    const metaQuery = db.queryReadOnly<SessionMetaRow>(
      `SELECT id, harness, project, machine, started_at, ended_at, turn_count,
              last_seq, last_compaction_seq, first_prompt, title, summary
       FROM sessions WHERE id = ?`,
      [req.session_id],
    );
    totalRowsRead += metaQuery.rowsRead;
    const meta = metaQuery.rows[0];
    if (!meta) {
      results.push({
        session_id: req.session_id,
        found: false,
        mode: req.mode,
        turns: [],
        truncated: false,
        has_more: false,
        next_seq: null,
      });
      continue;
    }

    const sessionInfo = {
      harness: meta.harness,
      project: meta.project,
      machine: meta.machine,
      started_at: meta.started_at,
      ended_at: meta.ended_at,
      turn_count: meta.turn_count,
      last_seq: meta.last_seq,
      last_compaction_seq: meta.last_compaction_seq,
      title: meta.title ?? meta.first_prompt ?? null,
      summary: meta.summary ?? null,
    };

    if (req.mode === "resume") {
      // Opening 1–2 user prompts anchor the original task/goal.
      const openingQuery = db.queryReadOnly<SessionTurnRecord & SqlRow>(
        `SELECT seq, role, ts, text, tool_name, tool_ok
         FROM turns
         WHERE session_id = ? AND role = 'user'
         ORDER BY seq ASC
         LIMIT 2`,
        [req.session_id],
      );
      totalRowsRead += openingQuery.rowsRead;
      const openingBudget = Math.min(3_000, Math.floor(itemBudget * 0.25));
      const openingFit = fitTurnsFromStart(openingQuery.rows, openingBudget);
      const tailBudget = Math.max(0, itemBudget - openingFit.charsUsed);

      let resumedFrom: "compaction" | "tail" | "full";
      let keptTurns: SessionTurnRecord[];
      let turnsTruncated: boolean;
      let tailCharsUsed: number;

      if (meta.last_compaction_seq !== null) {
        resumedFrom = "compaction";
        // Fetch the compaction marker itself PLUS the newest post-compaction turns (DESC + reverse)
        // so >100 post-compaction turns never drop the actual newest tail of the session.
        const markerQuery = db.queryReadOnly<SessionTurnRecord & SqlRow>(
          `SELECT seq, role, ts, text, tool_name, tool_ok
           FROM turns
           WHERE session_id = ? AND seq = ?
           LIMIT 1`,
          [req.session_id, meta.last_compaction_seq],
        );
        totalRowsRead += markerQuery.rowsRead;

        const postQuery = db.queryReadOnly<SessionTurnRecord & SqlRow>(
          `SELECT seq, role, ts, text, tool_name, tool_ok
           FROM turns
           WHERE session_id = ? AND seq > ?
           ORDER BY seq DESC
           LIMIT ?`,
          [req.session_id, meta.last_compaction_seq, MAX_WINDOW_TURNS + 1],
        );
        totalRowsRead += postQuery.rowsRead;

        const hitPostRowLimit = postQuery.rows.length > MAX_WINDOW_TURNS;
        const newestPost = (
          hitPostRowLimit ? postQuery.rows.slice(0, MAX_WINDOW_TURNS) : postQuery.rows
        ).reverse();

        const marker = markerQuery.rows[0];
        if (marker) {
          const markerCap = Math.min(4_000, Math.floor(tailBudget * 0.3));
          const markerFit = fitTurnsFromStart([marker], markerCap);
          const restFit = fitTurnsFromEnd(
            newestPost,
            Math.max(0, tailBudget - markerFit.charsUsed),
          );
          keptTurns = [...markerFit.kept, ...restFit.kept];
          turnsTruncated =
            openingFit.truncated || markerFit.truncated || restFit.truncated || hitPostRowLimit;
          tailCharsUsed = markerFit.charsUsed + restFit.charsUsed;
        } else {
          const restFit = fitTurnsFromEnd(newestPost, tailBudget);
          keptTurns = restFit.kept;
          turnsTruncated = openingFit.truncated || restFit.truncated || hitPostRowLimit;
          tailCharsUsed = restFit.charsUsed;
        }
      } else {
        const recentQuery = db.queryReadOnly<SessionTurnRecord & SqlRow>(
          `SELECT seq, role, ts, text, tool_name, tool_ok
           FROM turns
           WHERE session_id = ?
           ORDER BY seq DESC
           LIMIT ?`,
          [req.session_id, MAX_WINDOW_TURNS + 1],
        );
        totalRowsRead += recentQuery.rowsRead;

        const hitRowLimit = recentQuery.rows.length > MAX_WINDOW_TURNS;
        const chronological = (
          hitRowLimit ? recentQuery.rows.slice(0, MAX_WINDOW_TURNS) : recentQuery.rows
        ).reverse();
        const tailFit = fitTurnsFromEnd(chronological, tailBudget);
        keptTurns = tailFit.kept;
        turnsTruncated = openingFit.truncated || tailFit.truncated || hitRowLimit;
        tailCharsUsed = tailFit.charsUsed;
        resumedFrom = !hitRowLimit && !tailFit.truncated ? "full" : "tail";
      }

      // Avoid duplicating opening prompt rows that are already present in `turns`.
      const turnSeqs = new Set(keptTurns.map((t) => t.seq));
      const dedupedOpening = openingFit.kept.filter((t) => !turnSeqs.has(t.seq));
      const actualOpeningChars = dedupedOpening.reduce((sum, t) => sum + t.text.length + 64, 0);

      remainingBatchChars = Math.max(0, remainingBatchChars - actualOpeningChars - tailCharsUsed);
      totalTurnsReturned += dedupedOpening.length + keptTurns.length;

      results.push({
        session_id: req.session_id,
        found: true,
        mode: "resume",
        resumed_from: resumedFrom,
        session: sessionInfo,
        opening_prompts: dedupedOpening,
        turns: keptTurns,
        truncated: turnsTruncated,
        has_more: false,
        next_seq: null,
      });
      continue;
    }

    // `mode === "window"`
    let lowSeq = 1;
    let highSeq = meta.last_seq;
    if (typeof req.around_seq === "number" && Number.isFinite(req.around_seq)) {
      const center = Math.max(1, Math.floor(req.around_seq));
      const win = clampInt(req.window, DEFAULT_AROUND_WINDOW, 0, MAX_AROUND_WINDOW);
      lowSeq = Math.max(1, center - win);
      highSeq = center + win;
    } else {
      if (typeof req.from_seq === "number" && Number.isFinite(req.from_seq)) {
        lowSeq = Math.max(1, Math.floor(req.from_seq));
      }
      if (typeof req.to_seq === "number" && Number.isFinite(req.to_seq)) {
        highSeq = Math.max(lowSeq, Math.floor(req.to_seq));
      }
    }

    const windowQuery = db.queryReadOnly<SessionTurnRecord & SqlRow>(
      `SELECT seq, role, ts, text, tool_name, tool_ok
       FROM turns
       WHERE session_id = ? AND seq >= ? AND seq <= ?
       ORDER BY seq ASC
       LIMIT ?`,
      [req.session_id, lowSeq, highSeq, MAX_WINDOW_TURNS + 1],
    );
    totalRowsRead += windowQuery.rowsRead;

    const hitRowLimit = windowQuery.rows.length > MAX_WINDOW_TURNS;
    const candidates = hitRowLimit ? windowQuery.rows.slice(0, MAX_WINDOW_TURNS) : windowQuery.rows;
    const fitted = fitTurnsFromStart(candidates, itemBudget);
    remainingBatchChars = Math.max(0, remainingBatchChars - fitted.charsUsed);
    totalTurnsReturned += fitted.kept.length;

    const lastKeptSeq = fitted.kept.at(-1)?.seq ?? null;
    // Exact remaining-row check: only true when additional rows exist inside `[lowSeq, highSeq]`.
    const hasMore = hitRowLimit || fitted.kept.length < candidates.length;
    const nextSeq = hasMore && lastKeptSeq !== null ? lastKeptSeq + 1 : null;

    results.push({
      session_id: req.session_id,
      found: true,
      mode: "window",
      session: sessionInfo,
      turns: fitted.kept,
      truncated: fitted.truncated || hitRowLimit,
      has_more: hasMore,
      next_seq: nextSeq,
    });
  }

  maybeRecordTelemetry(db, options, {
    tool: "read_session",
    mode: anyResume ? "resume" : "window",
    ok: true,
    rowsReturned: totalTurnsReturned,
    rowsRead: totalRowsRead,
    startMs,
  });

  return { reads: results };
}

// ---------------------------------------------------------------------------
// 4. query_sessions
// ---------------------------------------------------------------------------

export interface QuerySessionsInput {
  sql: string;
}

export function querySessions(
  db: SqlDb,
  input: QuerySessionsInput,
  options: RetrievalExecutionOptions = {},
): GuardedSqlResult {
  const startMs = Date.now();
  const caller = effectiveCaller(options);
  const budgetKey = cleanFilter(caller.memberId) ?? "default";

  try {
    const res = executeGuardedSql(db, input?.sql ?? "", {
      budgetKey,
      ...(options.sqlBudget ? { budget: options.sqlBudget } : {}),
      ...(caller.nowMs !== undefined ? { nowMs: caller.nowMs } : {}),
    });

    maybeRecordTelemetry(db, options, {
      tool: "query_sessions",
      mode: "sql",
      ok: true,
      rowsReturned: res.rowCount,
      rowsRead: res.rowsRead,
      startMs,
    });

    return res;
  } catch (err) {
    const errorCode = err instanceof SqlGuardError ? err.code : "SQL_EXECUTION_ERROR";
    maybeRecordTelemetry(db, options, {
      tool: "query_sessions",
      mode: "sql",
      ok: false,
      errorCode,
      rowsReturned: 0,
      rowsRead: 0,
      startMs,
    });
    throw err;
  }
}
