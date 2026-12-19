// Canonical 4 read-only MCP tool definitions, pluggable `ToolRegistry`, and pure
// Web-Standard Streamable HTTP MCP JSON-RPC 2.0 handler (spec §8.1, §8.2).
//
// `CORE_MCP_TOOLS` is the single source of truth shared by:
// - the live `/mcp` endpoint (Node + Cloudflare workerd)
// - `scripts/docs-gen.mjs` (`apps/docs/src/content/docs/reference/mcp-verbs.md`)
// - harness schema-parity tests (Pi, Hermes, etc.).

import type { SqlDb } from "./db/types.js";
import { BodyTooLargeError, MAX_JSON_BODY_BYTES, readBoundedText } from "./http-body.js";
import type { McpCallerContext } from "./mcp-events.js";
import { readPrimer } from "./primer.js";
import {
  listSessions,
  querySessions,
  readSession,
  RetrievalError,
  searchSessions,
  type ListSessionsInput,
  type QuerySessionsInput,
  type ReadSessionInput,
  type SearchSessionsInput,
} from "./retrieval.js";
import { SqlGuardError, type RowsReadBudget } from "./sql-guard.js";

export const MCP_PROTOCOL_VERSION = "2025-03-26" as const;

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties?: boolean;
  };
}

export interface RegisteredMcpTool {
  definition: McpToolDefinition;
  handler: (args: Record<string, unknown>, ctx: McpToolCallContext) => unknown | Promise<unknown>;
}

export interface McpToolCallContext {
  caller: McpCallerContext;
  sqlBudget?: RowsReadBudget | undefined;
}

const QUERY_SESSIONS_SCHEMA_DOC = [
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
 * The 4 sacred read-only MCP tool definitions (never add agent write tools).
 */
export const CORE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "list_sessions",
    description:
      "Browse, filter, or count past agent sessions without text search. Returns session metadata, turn count, token total, title (or opening prompt), and 2-line summary. Use first when orienting by date/project or resuming a recent session.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive).",
        },
        to: {
          type: "string",
          description: "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive).",
        },
        project: { type: "string", description: "Exact project/repository name filter." },
        harness: {
          type: "string",
          description:
            "Agent harness filter (claude, codex, pi, opencode, cordis, antigravity, hermes).",
        },
        machine: { type: "string", description: "Machine hostname/label filter." },
        member_id: {
          type: "string",
          description: "Optional team member ID filter (Teams shelves).",
        },
        sort: {
          type: "string",
          enum: ["newest", "oldest"],
          description: "Sort order by started_at (default 'newest').",
        },
        count_only: {
          type: "boolean",
          description: "If true, return only total_count without session rows.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum sessions to return (default 15, max 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset (default 0).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_sessions",
    description:
      "Search across verbatim conversation turns, failure-aware tool-call breadcrumbs, and session titles/summaries using FTS5 (default) or exact literal substring matching (mode: 'exact'). Returns snippets, total_matches, and optional surrounding context turns.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query (FTS5 syntax in mode 'fts'; literal substring in mode 'exact').",
        },
        scope: {
          type: "string",
          enum: ["all", "turns", "tools", "documents"],
          description:
            "Search everything ('all', default), conversation turns ('turns'), tool calls ('tools'), or imported documents ('documents').",
        },
        mode: {
          type: "string",
          enum: ["fts", "exact"],
          description:
            "Search engine mode: 'fts' (BM25-ranked FTS5, default) or 'exact' (case-sensitive literal substring via instr()).",
        },
        session_id: { type: "string", description: "Restrict search to a single session ID." },
        from: {
          type: "string",
          description: "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
        },
        to: {
          type: "string",
          description: "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
        },
        project: { type: "string", description: "Exact project/repository name filter." },
        harness: { type: "string", description: "Agent harness filter." },
        machine: { type: "string", description: "Machine hostname/label filter." },
        member_id: { type: "string", description: "Optional team member ID filter." },
        tool_ok: {
          type: "boolean",
          description:
            "Filter tool turns by outcome (false = failed tool calls with error/stderr tail; true = succeeded).",
        },
        context_turns: {
          type: "integer",
          minimum: 0,
          maximum: 3,
          description:
            "Number of surrounding turns before and after each match to include (default 1, range 0..3).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum matches to return (default 15, max 50).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Pagination offset (default 0).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_session",
    description:
      "Read verbatim turn windows from up to 5 sessions in a single batched call, OR continue a session from another harness with mode: 'resume' (returns opening 1-2 user prompts plus everything since last compaction, or the trailing ~25 KB if uncompacted).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        reads: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          description: "Batch of 1 to 5 session read requests.",
          items: {
            type: "object",
            properties: {
              session_id: { type: "string", description: "Target session ID." },
              mode: {
                type: "string",
                enum: ["window", "resume"],
                description:
                  "'window' (default) reads a seq range; 'resume' returns opening 1-2 user prompts + post-compaction or trailing ~25 KB.",
              },
              from_seq: {
                type: "integer",
                minimum: 1,
                description: "Start turn sequence (inclusive, mode 'window').",
              },
              to_seq: {
                type: "integer",
                minimum: 1,
                description: "End turn sequence (inclusive, mode 'window').",
              },
              around_seq: {
                type: "integer",
                minimum: 1,
                description: "Center turn sequence for window read (mode 'window').",
              },
              window: {
                type: "integer",
                minimum: 0,
                maximum: 40,
                description: "Turns before and after around_seq (default 6, max 40).",
              },
              max_chars: {
                type: "integer",
                minimum: 500,
                maximum: 60000,
                description: "Character budget for this read (default 25000, max 60000).",
              },
            },
            required: ["session_id"],
            additionalProperties: false,
          },
        },
      },
      required: ["reads"],
      additionalProperties: false,
    },
  },
  {
    name: "query_sessions",
    description: QUERY_SESSIONS_SCHEMA_DOC,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: "Single read-only SQLite SELECT (or non-recursive WITH ... SELECT) query.",
        },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
];

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredMcpTool>();

  register(tool: RegisteredMcpTool): void {
    this.tools.set(tool.definition.name, tool);
  }

  listTools(): McpToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => t.definition);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    ctx: McpToolCallContext,
  ): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new RetrievalError("UNKNOWN_TOOL", `Unknown MCP tool '${name}'.`);
    }
    return tool.handler(args, ctx);
  }
}

/** Create a `ToolRegistry` pre-loaded with the 4 core read-only Librarian tools. */
export function createCoreToolRegistry(db: SqlDb): ToolRegistry {
  const registry = new ToolRegistry();
  const [listDef, searchDef, readDef, queryDef] = CORE_MCP_TOOLS;

  registry.register({
    definition: listDef!,
    handler: (args, ctx) => listSessions(db, args as ListSessionsInput, { caller: ctx.caller }),
  });

  registry.register({
    definition: searchDef!,
    handler: (args, ctx) =>
      searchSessions(db, args as unknown as SearchSessionsInput, {
        caller: ctx.caller,
        sqlBudget: ctx.sqlBudget,
      }),
  });

  registry.register({
    definition: readDef!,
    handler: (args, ctx) =>
      readSession(db, args as unknown as ReadSessionInput, { caller: ctx.caller }),
  });

  registry.register({
    definition: queryDef!,
    handler: (args, ctx) =>
      querySessions(db, args as unknown as QuerySessionsInput, {
        caller: ctx.caller,
        sqlBudget: ctx.sqlBudget,
      }),
  });

  return registry;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

function jsonRpcResult(id: string | number | null, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  httpStatus = 200,
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: httpStatus,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export interface McpHandlerDeps {
  db: SqlDb;
  registry: ToolRegistry;
  caller: McpCallerContext;
  sqlBudget?: RowsReadBudget | undefined;
  serverName?: string | undefined;
  serverVersion?: string | undefined;
}

/**
 * Handle a Streamable HTTP MCP JSON-RPC 2.0 POST request in pure Web-Standard Fetch API.
 * Never leaks stack traces into model context; tool validation/SQL errors return structured
 * `isError: true` tool results so agents can self-correct.
 */
export async function handleMcpRequest(request: Request, deps: McpHandlerDeps): Promise<Response> {
  let rawText: string;
  try {
    rawText = await readBoundedText(request, MAX_JSON_BODY_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return jsonRpcError(null, -32600, "MCP request exceeds 64 KiB limit.", 413);
    }
    return jsonRpcError(null, -32700, "Failed to read request body.", 400);
  }

  let body: JsonRpcRequest;
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request object.", 400);
    }
    body = parsed as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON body.", 400);
  }

  const id =
    typeof body.id === "string" || typeof body.id === "number" || body.id === null ? body.id : null;
  const isNotification = body.id === undefined;

  if (body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 request.", 400);
  }

  if (body.method === "notifications/initialized" || body.method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }

  if (body.method === "initialize") {
    const instructions = readPrimer(deps.db);
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: {
        name: deps.serverName ?? "the-librarian",
        version: deps.serverVersion ?? "2.0.0",
      },
      instructions,
    });
  }

  if (body.method === "ping") {
    return jsonRpcResult(id, {});
  }

  if (body.method === "tools/list") {
    return jsonRpcResult(id, { tools: deps.registry.listTools() });
  }

  if (body.method === "tools/call") {
    const params =
      body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : null;
    const toolName = typeof params?.name === "string" ? params.name : "";
    if (!toolName) {
      return jsonRpcError(id, -32602, "tools/call requires a string 'name' parameter.");
    }
    if (!deps.registry.has(toolName)) {
      return jsonRpcError(id, -32602, `Unknown tool '${toolName}'.`);
    }
    const toolArgs =
      params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      const result = await deps.registry.callTool(toolName, toolArgs, {
        caller: deps.caller,
        sqlBudget: deps.sqlBudget,
      });
      return jsonRpcResult(id, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: false,
      });
    } catch (err) {
      const message =
        err instanceof RetrievalError || err instanceof SqlGuardError
          ? `[${err.code}] ${err.message}`
          : "Tool execution failed.";
      return jsonRpcResult(id, {
        content: [{ type: "text", text: message }],
        isError: true,
      });
    }
  }

  if (isNotification) {
    return new Response(null, { status: 202 });
  }

  return jsonRpcError(id, -32601, `Method not found: '${body.method}'.`);
}
