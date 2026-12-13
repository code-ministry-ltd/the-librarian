import { describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.js";
import { createNodeSqlDb } from "../helpers/node-sql-db.js";
import { runSchemaContract } from "./schema.contract.js";

describe("SQLite schema & migrations (Node 24 node:sqlite)", () => {
  it("satisfies the full shared schema, FTS5 trigger, cascade, and transaction contract", () => {
    const handle = createNodeSqlDb();
    try {
      runSchemaContract(handle.db);
    } finally {
      handle.close();
    }
  });

  it("enforces OS/SQLite-level readOnly refusal on queryReadOnly()", () => {
    const handle = createNodeSqlDb();
    try {
      migrate(handle.db);
      expect(() =>
        handle.db.queryReadOnly("INSERT INTO meta (key, value) VALUES ('k', 'v')"),
      ).toThrow(/readonly/i);
      expect(() => handle.db.queryReadOnly("DROP TABLE meta")).toThrow(/readonly/i);
    } finally {
      handle.close();
    }
  });
});
