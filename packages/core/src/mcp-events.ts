// Content-free MCP tool usage & search-quality telemetry (spec §4, §7.2).
//
// Records ONLY metadata (timestamps, caller harness/model/member, tool, mode,
// ok/error_code, row counts, latency, and consecutive_search streak). Never
// stores query strings, SQL text, or turn prose.

import type { SqlDb } from "./db/types.js";

export type McpToolName = "list_sessions" | "search_sessions" | "read_session" | "query_sessions";

export const CONSECUTIVE_SEARCH_WINDOW_MS = 60_000;

export interface McpCallerContext {
  memberId?: string | null | undefined;
  harness?: string | null | undefined;
  model?: string | null | undefined;
  /** Deterministic epoch-ms override for testing. */
  nowMs?: number | undefined;
}

export interface RecordMcpEventInput {
  tool: McpToolName;
  mode?: string | null | undefined;
  ok: boolean;
  errorCode?: string | null | undefined;
  rowsReturned?: number | undefined;
  rowsRead?: number | undefined;
  durationMs?: number | undefined;
  caller?: McpCallerContext | undefined;
}

export interface RecordedMcpEvent {
  ts: string;
  tool: McpToolName;
  mode: string | null;
  ok: 0 | 1;
  errorCode: string | null;
  rowsReturned: number;
  rowsRead: number;
  durationMs: number;
  consecutiveSearch: number;
}

function cleanStr(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonNegInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/**
 * Record one content-free `mcp_events` telemetry row.
 * For `search_sessions`, detects whether the same caller (`member_id`, `harness`)
 * just issued a `search_sessions` call within the past 60 seconds and increments
 * `consecutive_search` so the Tool Usage dashboard can surface repeat-search friction.
 */
export function recordMcpEvent(db: SqlDb, input: RecordMcpEventInput): RecordedMcpEvent {
  const nowMs = input.caller?.nowMs ?? Date.now();
  const ts = new Date(nowMs).toISOString();
  const day = ts.slice(0, 10);
  const month = ts.slice(0, 7);
  const memberId = cleanStr(input.caller?.memberId);
  const harness = cleanStr(input.caller?.harness)?.toLowerCase() ?? null;
  const model = cleanStr(input.caller?.model);
  const mode = cleanStr(input.mode);
  const ok: 0 | 1 = input.ok ? 1 : 0;
  const errorCode = ok === 1 ? null : cleanStr(input.errorCode);
  const rowsReturned = nonNegInt(input.rowsReturned);
  const rowsRead = nonNegInt(input.rowsRead);
  const durationMs = nonNegInt(input.durationMs);

  let consecutiveSearch = 1;
  if (input.tool === "search_sessions") {
    const cutoffIso = new Date(nowMs - CONSECUTIVE_SEARCH_WINDOW_MS).toISOString();
    const cutoffDay = cutoffIso.slice(0, 10);
    const prev = db.exec<{ tool: string; ts: string; consecutive_search: number }>(
      `SELECT tool, ts, consecutive_search
       FROM mcp_events
       WHERE day >= ? AND ts >= ?
         AND COALESCE(member_id, '') = ? AND COALESCE(harness, '') = ?
       ORDER BY id DESC
       LIMIT 1`,
      [cutoffDay, cutoffIso, memberId ?? "", harness ?? ""],
    ).rows[0];

    if (prev && prev.tool === "search_sessions" && prev.ts <= ts) {
      consecutiveSearch = Math.max(1, prev.consecutive_search) + 1;
    }
  }

  db.exec(
    `INSERT INTO mcp_events (
       ts, day, month, member_id, harness, model, tool, mode,
       ok, error_code, rows_returned, rows_read, duration_ms, consecutive_search
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ts,
      day,
      month,
      memberId,
      harness,
      model,
      input.tool,
      mode,
      ok,
      errorCode,
      rowsReturned,
      rowsRead,
      durationMs,
      consecutiveSearch,
    ],
  );

  return {
    ts,
    tool: input.tool,
    mode,
    ok,
    errorCode,
    rowsReturned,
    rowsRead,
    durationMs,
    consecutiveSearch,
  };
}
