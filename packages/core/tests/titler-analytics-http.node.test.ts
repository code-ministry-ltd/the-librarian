import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runTitlerAnalyticsHttpContract } from "./titler-analytics-http.contract.js";

describe("titler, analytics, MCP server & Hono HTTP router (Node 24 node:sqlite)", () => {
  it("satisfies the end-to-end titler, usage/MCP analytics, MCP JSON-RPC, and HTTP API contract", async () => {
    const handle = createNodeSqlDb();
    try {
      await runTitlerAnalyticsHttpContract(() => handle.db);
    } finally {
      handle.close();
    }
  });
});
