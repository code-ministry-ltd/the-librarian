import { env, runInDurableObject } from "cloudflare:test";
import { it } from "vitest";
import { runV1VaultImportContract } from "../v1-vault-import.contract.js";
import type { TestLibrarianDO } from "./worker.js";

it("imports a 1.x vault as searchable documents on workerd SQLite", async () => {
  const { LIBRARIAN_DO } = env as unknown as {
    LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
  };
  const stub = LIBRARIAN_DO.get(LIBRARIAN_DO.idFromName("v1-vault-import-test"));
  await runInDurableObject(stub, async (instance) => {
    await runV1VaultImportContract(instance.getSqlDb());
  });
});
