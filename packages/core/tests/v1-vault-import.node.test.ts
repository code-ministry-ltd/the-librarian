import { it } from "vitest";
import { createNodeSqlDb } from "./helpers/node-sql-db.js";
import { runV1VaultImportContract } from "./v1-vault-import.contract.js";

it("imports a 1.x vault as searchable documents on Node SQLite", async () => {
  const handle = createNodeSqlDb();
  try {
    await runV1VaultImportContract(handle.db);
  } finally {
    handle.close();
  }
});
