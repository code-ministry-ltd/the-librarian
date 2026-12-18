// The Librarian 2.0's 4 sacred read-only MCP tools, registered natively in Pi.
//
// Tool names, descriptions, and parameter schemas mirror `@the-librarian/core`'s
// `CORE_MCP_TOOLS` verbatim (pinned mechanically by `tests/schema-parity.test.ts`).
// Zero agent write tools. Fail-soft: proxy errors return short text, never throw.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { McpClientError, type McpClient } from "./mcp-client.js";

function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

interface LibrarianToolSpec {
  name: string;
  label: string;
  description: string;
  parameters: TSchema;
}

const QUERY_SESSIONS_DESCRIPTION = [
  "Execute a single read-only SQLite SELECT (or non-recursive WITH ... SELECT) query over the Librarian database.",
  "Enforces read-only AST validation, EXPLAIN QUERY PLAN index safety (no unindexed full scans on `turns`, no Cartesian joins, <=50-byte LIKE), LIMIT 200, 64 KiB output cap, and an hourly rowsRead budget.",
  "",
  "Available tables:",
  "- sessions(id, member_id, harness, project, machine, started_at, ended_at, last_seq, last_compaction_seq, turn_count, first_prompt, title, summary, settled_at, source)",
  "- turns(id, session_id, seq, role, ts, text, tool_name, tool_ok) -- indexed on (session_id, seq) and (ts DESC); filter by session_id, ts, or join turns_fts",
  "- turns_fts(text) -- FTS5 virtual table synced to turns(rowid=turns.id); query with `WHERE turns_fts MATCH '...'`",
  "- usage_events(id, session_id, member_id, is_private, ts, day, month, harness, provider, model_raw, model, project, machine, input_uncached, cache_read, cache_write, output, reasoning, cost_usd)",
  "- usage_daily(day, month, member_id, harness, model, project, machine, call_count, input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact)",
  "- mcp_events(id, ts, day, month, member_id, harness, model, tool, mode, ok, error_code, rows_returned, rows_read, duration_ms, consecutive_search)",
].join("\n");

/**
 * The 4 read-only v2 MCP tools (pinned against `@the-librarian/core` `CORE_MCP_TOOLS`).
 */
export function librarianToolSpecs(): LibrarianToolSpec[] {
  return [
    {
      name: "list_sessions",
      label: "List sessions",
      description:
        "Browse, filter, or count past agent sessions without text search. Returns session metadata, turn count, token total, title (or opening prompt), and 2-line summary. Use first when orienting by date/project or resuming a recent session.",
      parameters: Type.Object(
        {
          from: Type.Optional(
            Type.String({
              description: "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive).",
            }),
          ),
          to: Type.Optional(
            Type.String({
              description: "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive).",
            }),
          ),
          project: Type.Optional(
            Type.String({ description: "Exact project/repository name filter." }),
          ),
          harness: Type.Optional(
            Type.String({
              description:
                "Agent harness filter (claude, codex, pi, opencode, cordis, antigravity, hermes).",
            }),
          ),
          machine: Type.Optional(Type.String({ description: "Machine hostname/label filter." })),
          member_id: Type.Optional(
            Type.String({ description: "Optional team member ID filter (Teams shelves)." }),
          ),
          sort: Type.Optional(
            Type.Union([Type.Literal("newest"), Type.Literal("oldest")], {
              description: "Sort order by started_at (default 'newest').",
            }),
          ),
          count_only: Type.Optional(
            Type.Boolean({
              description: "If true, return only total_count without session rows.",
            }),
          ),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 100,
              description: "Maximum sessions to return (default 15, max 100).",
            }),
          ),
          offset: Type.Optional(
            Type.Integer({ minimum: 0, description: "Pagination offset (default 0)." }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: "search_sessions",
      label: "Search sessions",
      description:
        "Search across verbatim conversation turns, failure-aware tool-call breadcrumbs, and session titles/summaries using FTS5 (default) or exact literal substring matching (mode: 'exact'). Returns snippets, total_matches, and optional surrounding context turns.",
      parameters: Type.Object(
        {
          query: Type.String({
            description:
              "Search query (FTS5 syntax in mode 'fts'; literal substring in mode 'exact').",
          }),
          scope: Type.Optional(
            Type.Union(
              [
                Type.Literal("all"),
                Type.Literal("turns"),
                Type.Literal("tools"),
                Type.Literal("documents"),
              ],
              {
                description:
                  "Search everything ('all', default), conversation turns ('turns'), tool calls ('tools'), or imported documents ('documents').",
              },
            ),
          ),
          mode: Type.Optional(
            Type.Union([Type.Literal("fts"), Type.Literal("exact")], {
              description:
                "Search engine mode: 'fts' (BM25-ranked FTS5, default) or 'exact' (case-sensitive literal substring via instr()).",
            }),
          ),
          session_id: Type.Optional(
            Type.String({ description: "Restrict search to a single session ID." }),
          ),
          from: Type.Optional(
            Type.String({
              description: "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
            }),
          ),
          to: Type.Optional(
            Type.String({
              description: "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
            }),
          ),
          project: Type.Optional(
            Type.String({ description: "Exact project/repository name filter." }),
          ),
          harness: Type.Optional(Type.String({ description: "Agent harness filter." })),
          machine: Type.Optional(Type.String({ description: "Machine hostname/label filter." })),
          member_id: Type.Optional(Type.String({ description: "Optional team member ID filter." })),
          tool_ok: Type.Optional(
            Type.Boolean({
              description:
                "Filter tool turns by outcome (false = failed tool calls with error/stderr tail; true = succeeded).",
            }),
          ),
          context_turns: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: 3,
              description:
                "Number of surrounding turns before and after each match to include (default 1, range 0..3).",
            }),
          ),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: 50,
              description: "Maximum matches to return (default 15, max 50).",
            }),
          ),
          offset: Type.Optional(
            Type.Integer({ minimum: 0, description: "Pagination offset (default 0)." }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: "read_session",
      label: "Read session",
      description:
        "Read verbatim turn windows from up to 5 sessions in a single batched call, OR continue a session from another harness with mode: 'resume' (returns opening 1-2 user prompts plus everything since last compaction, or the trailing ~25 KB if uncompacted).",
      parameters: Type.Object(
        {
          reads: Type.Array(
            Type.Object(
              {
                session_id: Type.String({ description: "Target session ID." }),
                mode: Type.Optional(
                  Type.Union([Type.Literal("window"), Type.Literal("resume")], {
                    description:
                      "'window' (default) reads a seq range; 'resume' returns opening 1-2 user prompts + post-compaction or trailing ~25 KB.",
                  }),
                ),
                from_seq: Type.Optional(
                  Type.Integer({
                    minimum: 1,
                    description: "Start turn sequence (inclusive, mode 'window').",
                  }),
                ),
                to_seq: Type.Optional(
                  Type.Integer({
                    minimum: 1,
                    description: "End turn sequence (inclusive, mode 'window').",
                  }),
                ),
                around_seq: Type.Optional(
                  Type.Integer({
                    minimum: 1,
                    description: "Center turn sequence for window read (mode 'window').",
                  }),
                ),
                window: Type.Optional(
                  Type.Integer({
                    minimum: 0,
                    maximum: 40,
                    description: "Turns before and after around_seq (default 6, max 40).",
                  }),
                ),
                max_chars: Type.Optional(
                  Type.Integer({
                    minimum: 500,
                    maximum: 60000,
                    description: "Character budget for this read (default 25000, max 60000).",
                  }),
                ),
              },
              { additionalProperties: false },
            ),
            {
              minItems: 1,
              maxItems: 5,
              description: "Batch of 1 to 5 session read requests.",
            },
          ),
        },
        { additionalProperties: false },
      ),
    },
    {
      name: "query_sessions",
      label: "Query sessions (SQL)",
      description: QUERY_SESSIONS_DESCRIPTION,
      parameters: Type.Object(
        {
          sql: Type.String({
            description: "Single read-only SQLite SELECT (or non-recursive WITH ... SELECT) query.",
          }),
        },
        { additionalProperties: false },
      ),
    },
  ];
}

export function registerLibrarianTools(pi: ExtensionAPI, mcp: McpClient): void {
  for (const spec of librarianToolSpecs()) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(_toolCallId, params) {
        try {
          const text = await mcp.callTool(spec.name, compact(params as Record<string, unknown>));
          return {
            content: [{ type: "text", text }],
            details: { ok: true, tool: spec.name },
          };
        } catch (err) {
          const message =
            err instanceof McpClientError
              ? err.message
              : `Librarian ${spec.name} failed unexpectedly.`;
          return {
            content: [{ type: "text", text: `Librarian unavailable: ${message}` }],
            details: { ok: false, tool: spec.name },
          };
        }
      },
    });
  }
}
