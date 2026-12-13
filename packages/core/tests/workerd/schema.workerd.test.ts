import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runSchemaContract } from "../db/schema.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("SQLite schema & migrations (Cloudflare workerd DO SQLite)", () => {
  it("satisfies the exact same schema, FTS5 trigger, cascade, and transaction contract inside workerd", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("schema-contract-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);

    await runInDurableObject(stub, (instance) => {
      runSchemaContract(instance.getSqlDb());
    });
  });
});
