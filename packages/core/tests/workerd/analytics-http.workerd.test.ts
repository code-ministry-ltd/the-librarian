import { env, runInDurableObject } from "cloudflare:test";
import { describe, it } from "vitest";
import { runAnalyticsHttpContract } from "../analytics-http.contract.js";
import type { TestLibrarianDO } from "./worker.js";

interface TestEnv {
  LIBRARIAN_DO: DurableObjectNamespace<TestLibrarianDO>;
}

describe("analytics, MCP server & Hono HTTP router (Cloudflare workerd DO SQLite)", () => {
  it("satisfies the end-to-end usage/MCP analytics, MCP JSON-RPC, and HTTP API contract", async () => {
    const typedEnv = env as unknown as TestEnv;
    const id = typedEnv.LIBRARIAN_DO.idFromName("analytics-http-test");
    const stub = typedEnv.LIBRARIAN_DO.get(id);
    await runInDurableObject(stub, async (instance) => {
      await runAnalyticsHttpContract(() => instance.getSqlDb());
    });
  });
});
