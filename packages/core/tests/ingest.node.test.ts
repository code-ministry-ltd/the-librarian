import { describe, it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runIngestContract } from "./ingest.contract.js";

describe("ingestTranscriptDelta & deleteSession (Node 24 node:sqlite)", () => {
  it("enforces defense-in-depth redaction, private-mode invariants, dedupe, usage_daily parity, and cascade hard-delete", () => {
    const handle = createNodeSqlDb();
    try {
      runIngestContract(() => handle.db);
    } finally {
      handle.close();
    }
  });
});
