import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runPrimerDbContract } from "./primer.contract.js";

describe("primer persistence (Node 24 node:sqlite)", () => {
  it("persists, validates, and clears the Global AGENTS.md addendum cleanly", () => {
    const handle = createNodeSqlDb();
    try {
      runPrimerDbContract(handle.db);
    } finally {
      handle.close();
    }
  });
});
