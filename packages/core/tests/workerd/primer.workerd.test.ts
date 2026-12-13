import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runPrimerDbContract } from "../primer.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("primer persistence (Cloudflare workerd DO SQLite)", () => {
  it("satisfies the full primer persistence, UTF-8 limit, and clearing contract inside workerd", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("primer-workerd-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);

    await runInDurableObject(stub, (instance) => {
      runPrimerDbContract(instance.getSqlDb());
    });
  });
});
