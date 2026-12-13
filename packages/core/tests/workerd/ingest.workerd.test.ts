import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runIngestContract } from "../ingest.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("ingestTranscriptDelta & deleteSession (Cloudflare workerd DO SQLite)", () => {
  it("enforces defense-in-depth redaction, private-mode invariants, dedupe, usage_daily parity, and cascade hard-delete", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("ingest-contract-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);
    await runInDurableObject(stub, (instance) => {
      runIngestContract(() => instance.getSqlDb());
    });
  });
});
