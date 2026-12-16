import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_JSON_BODY_BYTES } from "@the-librarian/core";
import { startLibrarianServer, type RunningLibrarianServer } from "../src/index.js";

describe("@the-librarian/server-node (real HTTP + real Node 24 node:sqlite)", () => {
  const tempDirs: string[] = [];
  const servers: RunningLibrarianServer[] = [];
  const rawHttpServers: http.Server[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (rawHttpServers.length > 0) {
      const s = rawHttpServers.pop()!;
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces SQLite readOnly, 0600 config.json, cookie auth, and hostile boundary validation", async () => {
    const dataDir = makeTempDir("librarian-srv-auth-");
    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);

    const configPath = path.join(dataDir, "config.json");
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    const adminToken = srv.configStore.getConfig().adminToken;
    expect(adminToken.startsWith("lib_")).toBe(true);

    // OS/SQLite-level `readOnly: true` connection refuses write SQL on `queryReadOnly`.
    expect(() =>
      srv.sqlite.db.queryReadOnly("INSERT INTO meta (key, value) VALUES ('x', 'y')"),
    ).toThrow(/readonly/i);
    expect(() => srv.sqlite.db.queryReadOnly("DROP TABLE meta")).toThrow(/readonly/i);

    // Public `/healthz` works; protected routes refuse unauthenticated requests with 401.
    const healthz = await fetch(`${srv.url}/healthz`);
    expect(healthz.status).toBe(200);
    // Reports the released package version (kept in step by release-please), not a constant.
    const { version } = (await import("../package.json", { with: { type: "json" } })).default;
    expect(((await healthz.json()) as { version: string }).version).toBe(version);
    for (const p of [
      "/primer.md",
      "/shelf/policy",
      "/mcp",
      "/transcript",
      "/api/sessions",
      "/api/auth/me",
    ]) {
      const res = await fetch(`${srv.url}${p}`, {
        method: p === "/mcp" || p === "/transcript" ? "POST" : "GET",
      });
      expect(res.status).toBe(401);
    }

    // Malformed percent-encoded cookie returns 401 (never 500 URIError).
    const badCookieRes = await fetch(`${srv.url}/api/sessions`, {
      headers: { cookie: "librarian_session=%E0%A4%A" },
    });
    expect(badCookieRes.status).toBe(401);

    // Hostile JSON `null`, invalid JSON, and oversized bodies on public auth/pairing routes return 400 / 413 (never 500).
    for (const endpoint of ["/api/auth/login", "/api/pairing/exchange"]) {
      expect(
        (
          await fetch(`${srv.url}${endpoint}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "null",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${srv.url}${endpoint}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not-json",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${srv.url}${endpoint}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: " ".repeat(MAX_JSON_BODY_BYTES + 32),
          })
        ).status,
      ).toBe(413);
    }

    // Cookie login & logout lifecycle.
    const goodLogin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: adminToken }),
    });
    expect(goodLogin.status).toBe(200);
    expect(goodLogin.headers.get("cache-control")).toBe("no-store");
    const setCookie = goodLogin.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    const cookiePair = setCookie.split(";")[0]!;

    const meRes = await fetch(`${srv.url}/api/auth/me`, { headers: { cookie: cookiePair } });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      authenticated: true,
      mode: "self-hosted",
      role: "owner",
      titler_configured: false,
    });

    const logoutRes = await fetch(`${srv.url}/api/auth/logout`, { method: "POST" });
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("pairs remote devices with single-use codes, enforces least-privilege device RBAC, revokes, and rate-limits", async () => {
    const dataDir = makeTempDir("librarian-srv-pair-");
    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);

    const adminToken = srv.configStore.getConfig().adminToken;
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    const codeRes = await fetch(`${srv.url}/api/pairing/code`, {
      method: "POST",
      headers: adminHeaders,
    });
    expect(codeRes.status).toBe(201);
    expect(codeRes.headers.get("cache-control")).toBe("no-store");
    const { code } = (await codeRes.json()) as { code: string; expires_at: string };
    expect(code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);

    const exchangeRes = await fetch(`${srv.url}/api/pairing/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, label: "macbook-air-tailnet" }),
    });
    expect(exchangeRes.status).toBe(201);
    const paired = (await exchangeRes.json()) as {
      device: { id: string; label: string };
      token: string;
    };
    expect(paired.token.startsWith("libd_")).toBe(true);

    // Code cannot be replayed.
    expect(
      (
        await fetch(`${srv.url}/api/pairing/exchange`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code, label: "attacker-box" }),
        })
      ).status,
    ).toBe(401);

    const deviceHeaders = {
      authorization: `Bearer ${paired.token}`,
      "content-type": "application/json",
      "x-librarian-harness": "claude",
      "x-librarian-model": "opus-4.6",
    };

    // Harnesses read the shelf's private-mode policy with the device token (self-hosted: allowed).
    const policyRes = await fetch(`${srv.url}/shelf/policy`, { headers: deviceHeaders });
    expect(policyRes.status).toBe(200);
    expect(((await policyRes.json()) as { allow_private_mode: boolean }).allow_private_mode).toBe(
      true,
    );

    // Device token CAN ingest transcripts and call read-only MCP search tools.
    const ingestRes = await fetch(`${srv.url}/transcript`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({
        conv_id: "node-live-1",
        harness: "claude",
        project: "the-librarian",
        machine: "macbook-air",
        turns: [
          { seq: 1, role: "user", ts: "2026-12-14T08:00:00.000Z", text: "Check VACUUM snapshot." },
          { seq: 2, role: "assistant", ts: "2026-12-14T08:01:00.000Z", text: "VACUUM INTO works." },
        ],
        usage: [
          {
            id: "node-u-1",
            ts: "2026-12-14T08:01:00.000Z",
            model: "claude-opus-4-6",
            input_uncached: 40_000,
            cache_read: 160_000,
            output: 8_000,
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(200);

    const mcpSearch = await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_sessions", arguments: { query: "VACUUM" } },
      }),
    });
    const mcpJson = (await mcpSearch.json()) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(mcpJson.result.isError).toBe(false);
    expect(JSON.parse(mcpJson.result.content[0]!.text)).toMatchObject({ total_matches: 2 });

    // Device token CANNOT perform server-admin actions (403 FORBIDDEN).
    for (const [method, endpoint] of [
      ["GET", "/api/devices"],
      ["POST", "/api/pairing/code"],
      ["GET", "/api/config/titler"],
      ["PUT", "/api/config/titler"],
      ["GET", "/api/export/sqlite"],
      ["GET", "/api/export/jsonl"],
      ["PUT", "/api/primer"],
      ["PUT", "/api/settings"],
    ] as const) {
      const r = await fetch(`${srv.url}${endpoint}`, {
        method,
        headers: deviceHeaders,
        ...(method === "PUT" ? { body: JSON.stringify({}) } : {}),
      });
      expect(r.status).toBe(403);
    }

    // Admin lists devices without exposing tokenHash, revokes device, and gets 404 on unknown ID.
    const devicesJson = (await (
      await fetch(`${srv.url}/api/devices`, { headers: adminHeaders })
    ).json()) as {
      devices: Record<string, unknown>[];
    };
    expect(devicesJson.devices).toHaveLength(1);
    expect(devicesJson.devices[0]).not.toHaveProperty("tokenHash");

    expect(
      (
        await fetch(`${srv.url}/api/devices/${paired.device.id}`, {
          method: "DELETE",
          headers: adminHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${srv.url}/api/devices/non-existent-id`, {
          method: "DELETE",
          headers: adminHeaders,
        })
      ).status,
    ).toBe(404);
    expect((await fetch(`${srv.url}/api/sessions`, { headers: deviceHeaders })).status).toBe(401);

    // Rate-limiter triggers 429 after repeated bad pairing codes.
    let sawRateLimit = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${srv.url}/api/pairing/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "AAAA-BBBB", label: "probe" }),
      });
      if (r.status === 429) {
        sawRateLimit = true;
        break;
      }
    }
    expect(sawRateLimit).toBe(true);
  });

  it("wires live titler config (origin-isolated API key), retention-first scheduler, and full JSONL/SQLite exports", async () => {
    const dataDir = makeTempDir("librarian-srv-maint-");

    // Two real local OpenAI-compatible mock endpoints to verify API-key origin isolation.
    const llmRequests: {
      server: "A" | "B";
      auth: string | undefined;
      model: string;
      maxTokens: number;
    }[] = [];
    const makeMockLlm = (tag: "A" | "B") =>
      http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model: string;
          max_tokens: number;
        };
        llmRequests.push({
          server: tag,
          auth: req.headers.authorization,
          model: parsed.model,
          maxTokens: parsed.max_tokens,
        });
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: "Fix WAL checkpoint race on shutdown",
                    summary:
                      "Added explicit TRUNCATE WAL checkpoint before closing SQLite handles.",
                  }),
                },
              },
            ],
          }),
        );
      });

    const llmServerA = makeMockLlm("A");
    const llmServerB = makeMockLlm("B");
    rawHttpServers.push(llmServerA, llmServerB);
    await new Promise<void>((resolve) => llmServerA.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => llmServerB.listen(0, "127.0.0.1", resolve));
    const portA = (llmServerA.address() as AddressInfo).port;
    const portB = (llmServerB.address() as AddressInfo).port;

    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);

    const adminToken = srv.configStore.getConfig().adminToken;
    const headers = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };

    // Ingest an expired unsettled session (45d old) and a recent idle session (2h old).
    await fetch(`${srv.url}/transcript`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conv_id: "sess-old",
        harness: "codex",
        project: "legacy-repo",
        turns: [
          {
            seq: 1,
            role: "user",
            ts: "2026-10-20T10:00:00.000Z",
            text: "Very old unsettled session to be pruned BEFORE titling.",
          },
        ],
        usage: [
          {
            id: "old-u-1",
            ts: "2026-10-20T10:00:05.000Z",
            model: "gpt-5.4",
            input_uncached: 10_000,
            cache_read: 90_000,
            output: 2_000,
          },
        ],
      }),
    });

    await fetch(`${srv.url}/transcript`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        conv_id: "sess-recent",
        harness: "claude",
        project: "the-librarian",
        turns: [
          {
            seq: 1,
            role: "user",
            ts: "2026-12-14T06:00:00.000Z",
            text: "Fix WAL checkpoint race on graceful shutdown.",
          },
        ],
      }),
    });

    // Configure titler pointing at server A with an API key; verify GET hides raw key.
    const apiKey = ["sk", "-local-", "marvin99"].join("");
    const putA = await fetch(`${srv.url}/api/config/titler`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        base_url: `http://127.0.0.1:${portA}/v1`,
        model: "qwen3.8-flash-next",
        api_key: apiKey,
      }),
    });
    expect(putA.status).toBe(200);
    const getTitler = await fetch(`${srv.url}/api/config/titler`, { headers });
    expect(await getTitler.json()).toEqual({
      configured: true,
      base_url: `http://127.0.0.1:${portA}/v1`,
      model: "qwen3.8-flash-next",
      has_api_key: true,
    });

    // Updating model on the SAME origin preserves the stored API key.
    const putSameOrigin = await fetch(`${srv.url}/api/config/titler`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        base_url: `http://127.0.0.1:${portA}/v1`,
        model: "qwen3.8-flash-next-v2",
      }),
    });
    expect(await putSameOrigin.json()).toMatchObject({ has_api_key: true });

    // Enable summaries + 30-day retention and run the live `srv.scheduler.runNow()`!
    await fetch(`${srv.url}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ summaries_enabled: true, retention_days: 30 }),
    });

    const pass = await srv.scheduler.runNow(Date.parse("2026-12-14T08:00:00.000Z"));
    // Retention pruned `sess-old` FIRST, so LLM was called ONLY once (for `sess-recent`, never `sess-old`).
    expect(pass.prunedSessions).toBe(1);
    expect(pass.settledCount).toBe(1);
    expect(pass.llmTitledCount).toBe(1);
    expect(llmRequests).toHaveLength(1);
    expect(llmRequests[0]).toEqual({
      server: "A",
      auth: `Bearer ${apiKey}`,
      model: "qwen3.8-flash-next-v2",
      maxTokens: 120,
    });

    // Changing `base_url` to a DIFFERENT origin (port B) without passing `api_key` DROPS the old key!
    const putDiffOrigin = await fetch(`${srv.url}/api/config/titler`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        base_url: `http://127.0.0.1:${portB}/v1`,
        model: "local-no-key",
      }),
    });
    expect(await putDiffOrigin.json()).toMatchObject({ configured: true, has_api_key: false });

    // Manual `POST /api/sessions/:id/title` hits server B with NO Authorization header!
    const manualTitle = await fetch(`${srv.url}/api/sessions/sess-recent/title`, {
      method: "POST",
      headers,
    });
    expect(manualTitle.status).toBe(200);
    expect(llmRequests).toHaveLength(2);
    expect(llmRequests[1]).toEqual({
      server: "B",
      auth: undefined,
      model: "local-no-key",
      maxTokens: 120,
    });

    // Clearing titler via `{ clear: true }` disables it cleanly.
    const cleared = await fetch(`${srv.url}/api/config/titler`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ clear: true }),
    });
    expect(await cleared.json()).toEqual({
      configured: false,
      base_url: null,
      model: null,
      has_api_key: false,
    });

    // JSONL export preserves historical `usage_daily` rollup even after `sess-old` was retention-pruned!
    const jsonlRes = await fetch(`${srv.url}/api/export/jsonl`, { headers });
    const jsonlText = await jsonlRes.text();
    expect(jsonlText).not.toContain(adminToken);
    expect(jsonlText).not.toContain(apiKey);
    const types = jsonlText
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { type: string }).type);
    expect(types).toContain("session");
    expect(types).toContain("turn");
    expect(types).toContain("usage_daily");

    // Atomic SQLite export opens cleanly, contains `sess-recent` + preserved `usage_daily`, and zero secrets.
    const sqliteRes = await fetch(`${srv.url}/api/export/sqlite`, { headers });
    const sqliteBytes = Buffer.from(await sqliteRes.arrayBuffer());
    expect(sqliteBytes.subarray(0, 16).toString("utf8")).toBe("SQLite format 3\0");
    expect(sqliteBytes.includes(Buffer.from(adminToken))).toBe(false);
    expect(sqliteBytes.includes(Buffer.from(apiKey))).toBe(false);

    const verifyCopy = path.join(makeTempDir("librarian-backup-check-"), "backup.sqlite");
    fs.writeFileSync(verifyCopy, sqliteBytes);
    const conn = new DatabaseSync(verifyCopy, { readOnly: true });
    try {
      const sess = conn.prepare("SELECT id, title FROM sessions").all() as {
        id: string;
        title: string;
      }[];
      expect(sess).toEqual([{ id: "sess-recent", title: "Fix WAL checkpoint race on shutdown" }]);
      const daily = conn.prepare("SELECT month, call_count FROM usage_daily").all() as {
        month: string;
        call_count: number;
      }[];
      expect(daily).toEqual([{ month: "2026-10", call_count: 1 }]);
    } finally {
      conn.close();
    }
  });

  it("serves static SPA assets with immutable hashed caching and SPA route fallback", async () => {
    const dataDir = makeTempDir("librarian-srv-spa-data-");
    const staticDir = makeTempDir("librarian-srv-spa-ui-");
    fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, "index.html"),
      "<!doctype html><div id='app'>Reading Room</div>",
    );
    fs.writeFileSync(path.join(staticDir, "assets", "bundle.js"), "console.log('ok');");

    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      staticDir,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);

    expect(await (await fetch(`${srv.url}/`)).text()).toContain("Reading Room");
    expect(await (await fetch(`${srv.url}/usage`)).text()).toContain("Reading Room");
    const asset = await fetch(`${srv.url}/assets/bundle.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await fetch(`${srv.url}/%2e%2e/config.json`)).status).toBe(404);
  });
});
