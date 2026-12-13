import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runRetrievalContract } from "./retrieval.contract.js";

describe("L2 retrieval primitives & mcp_events (Node 24 node:sqlite)", () => {
  it("passes the 20-session synthetic retrieval, resume, SQL, and telemetry regression suite", () => {
    const handle = createNodeSqlDb();
    try {
      runRetrievalContract(() => handle.db);
    } finally {
      handle.close();
    }
  });
});
