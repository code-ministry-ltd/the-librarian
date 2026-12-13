import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runRetrievalContract } from "../retrieval.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("L2 retrieval primitives & mcp_events (Cloudflare workerd DO SQLite)", () => {
  it("passes the 20-session synthetic retrieval, resume, SQL, and telemetry regression suite", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("retrieval-contract-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);
    await runInDurableObject(stub, (instance) => {
      runRetrievalContract(() => instance.getSqlDb());
    });
  });
});
