import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { once } from "node:events";
import { readDashboardUser } from "@librarian/mcp-server/extension";
import { it, expect, vi } from "vitest";

const identity = new AsyncLocalStorage<string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ getAll: () => [{ name: "authjs.session-token" }] }),
}));
vi.mock("@/auth", () => ({
  auth: async () => ({
    user: {
      provider: "github",
      sub: identity.getStore(),
      name: "Person",
      email: "person@example.org",
    },
  }),
}));

it("keeps concurrent member and administrator downloads in separate authenticated batches", async ({
  onTestFinished,
}) => {
  const zip = Buffer.alloc(22);
  zip.writeUInt32LE(0x06054b50);
  const server = createServer((req, res) => {
    const actor = readDashboardUser({ headers: req.headers });
    const allowed = actor.kind === "user" && actor.user.sub === "admin";
    const item = allowed
      ? { result: { data: zip.toString("base64") } }
      : {
          error: {
            message: "private filename",
            code: -32003,
            data: { code: "FORBIDDEN", httpStatus: 403 },
          },
        };
    const count = req.url?.split("?")[0]?.split(",").length ?? 1;
    res.writeHead(allowed ? 200 : 403, { "content-type": "application/json" });
    res.end(JSON.stringify(Array(count).fill(item)));
  });
  server.listen(0, "127.0.0.1");
  onTestFinished(() => {
    server.close();
    vi.unstubAllEnvs();
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  vi.stubEnv("LIBRARIAN_TRPC_URL", "http://127.0.0.1:" + address.port);
  const { GET } = await import("../app/vault/download/route");
  const [response, denied] = await Promise.all([
    identity.run("admin", GET),
    identity.run("member", GET),
  ]);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/zip");
  expect(response.headers.get("content-disposition")).toBe(
    'attachment; filename="librarian-vault.zip"',
  );
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(zip);
  expect(denied.status).toBe(502);
  expect(denied.headers.get("cache-control")).toContain("no-store");
  expect(await denied.text()).not.toContain("private filename");
});
