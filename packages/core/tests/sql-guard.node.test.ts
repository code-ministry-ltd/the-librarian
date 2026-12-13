import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runSqlGuardContract } from "./sql-guard.contract.js";

describe("sql-guard (Node 24 node:sqlite)", () => {
  it("enforces read-only AST, EXPLAIN plan safety, LIMIT 200, 64 KiB cap, and hourly rowsRead budget", () => {
    const handle = createNodeSqlDb();
    try {
      runSqlGuardContract(() => handle.db);
    } finally {
      handle.close();
    }
  });
});
