import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runSqlGuardContract } from "../sql-guard.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("sql-guard (Cloudflare workerd Durable Object SQLite)", () => {
  it("enforces read-only AST, EXPLAIN plan safety, LIMIT 200, 64 KiB cap, and hourly rowsRead budget", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("sql-guard-contract-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);
    await runInDurableObject(stub, (instance) => {
      runSqlGuardContract(() => instance.getSqlDb());
    });
  });
});
