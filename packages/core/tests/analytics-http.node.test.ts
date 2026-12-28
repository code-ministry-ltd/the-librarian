import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runAnalyticsHttpContract } from "./analytics-http.contract.js";

describe("analytics, MCP server & Hono HTTP router (Node node:sqlite)", () => {
  it("satisfies the end-to-end usage/MCP analytics, MCP JSON-RPC, and HTTP API contract", async () => {
    const handle = createNodeSqlDb();
    try {
      await runAnalyticsHttpContract(() => handle.db);
    } finally {
      handle.close();
    }
  });
});
