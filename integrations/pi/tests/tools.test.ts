import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { McpClientError, type McpClient } from "../extensions/librarian/mcp-client.js";
import { registerLibrarianTools } from "../extensions/librarian/tools.js";

interface RegisteredTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
}

describe("registerLibrarianTools (v2 4-tool read-only surface)", () => {
  it("registers the 4 read-only tools, strips undefined args, and fails soft on MCP errors", async () => {
    const tools = new Map<string, RegisteredTool>();
    const pi = {
      registerTool(def: RegisteredTool) {
        tools.set(def.name, def);
      },
    } as unknown as ExtensionAPI;

    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const mcp: McpClient = {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "query_sessions") {
          throw new McpClientError("network", "connection refused");
        }
        return JSON.stringify({ ok: true, tool: name });
      },
    };

    registerLibrarianTools(pi, mcp);
    expect([...tools.keys()]).toEqual([
      "list_sessions",
      "search_sessions",
      "read_session",
      "query_sessions",
    ]);

    const searchRes = await tools.get("search_sessions")!.execute("c1", {
      query: "SQLite",
      project: undefined,
      tool_ok: false,
    });
    expect(calls[0]).toEqual({
      name: "search_sessions",
      args: { query: "SQLite", tool_ok: false },
    });
    expect(searchRes.details).toEqual({ ok: true, tool: "search_sessions" });

    // Fail-soft: MCP error returns text envelope, never throws!
    const errRes = await tools.get("query_sessions")!.execute("c2", { sql: "SELECT 1" });
    expect(errRes.details).toEqual({ ok: false, tool: "query_sessions" });
    expect(errRes.content[0]?.text).toContain("Librarian unavailable: connection refused");
  });
});
