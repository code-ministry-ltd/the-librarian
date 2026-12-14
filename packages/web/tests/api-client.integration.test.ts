import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { ApiError, createLibrarianApiClient } from "../src/index.js";

/**
 * Layer 3 integration test: exercises ALL 21 methods of `createLibrarianApiClient`
 * against a REAL `@the-librarian/server-node` HTTP server backed by REAL Node 24 `node:sqlite`.
 */
describe("createLibrarianApiClient against live server-node + node:sqlite (Layer 3)", () => {
  const servers: RunningLibrarianServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("exercises cookie auth, sessions (list/failed-tools/search/window/resume/title/delete), analytics, primer, pricing, settings, titler, pairing & URL-encoded IDs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-web-api-"));
    tempDirs.push(dataDir);

    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);

    // Lightweight cookie jar mirroring browser `credentials: "include"`.
    let sessionCookie = "";
    const cookieFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (sessionCookie) headers.set("cookie", sessionCookie);
      const res = await fetch(input, { ...init, headers });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        if (setCookie.includes("Max-Age=0")) sessionCookie = "";
        else sessionCookie = setCookie.split(";")[0] ?? "";
      }
      return res;
    };

    const api = createLibrarianApiClient({ baseUrl: srv.url, fetchImpl: cookieFetch });
    expect(api.exportUrl("sqlite")).toBe(`${srv.url}/api/export/sqlite`);
    expect(api.exportUrl("jsonl")).toBe(`${srv.url}/api/export/jsonl`);

    // Unauthenticated getAuthMe throws ApiError(401).
    await expect(api.getAuthMe()).rejects.toMatchObject({
      name: "ApiError",
      status: 401,
    } satisfies Partial<ApiError>);

    // Login with adminToken sets HttpOnly cookie and unlocks getAuthMe.
    const adminToken = srv.configStore.getConfig().adminToken;
    expect(await api.loginWithToken(adminToken)).toMatchObject({ authenticated: true });
    expect(await api.getAuthMe()).toMatchObject({
      authenticated: true,
      mode: "self-hosted",
      role: "owner",
    });

    // Seed two sessions via live POST /transcript: one with a failed tool + compaction and URL-special ID, one clean.
    const encodedId = "sess/team:alpha#1";
    const seed = async (payload: Record<string, unknown>) =>
      fetch(`${srv.url}/transcript`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });

    await seed({
      conv_id: encodedId,
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      turns: [
        { seq: 1, role: "user", ts: "2026-12-14T08:00:00.000Z", text: "Fix flaky migration test." },
        {
          seq: 2,
          role: "tool",
          ts: "2026-12-14T08:01:00.000Z",
          text: "bash(pnpm test) -> error (exit 1)\nAssertionError: timeout",
          tool_name: "bash",
          tool_ok: false,
        },
        { seq: 3, role: "compaction", ts: "2026-12-14T08:02:00.000Z", text: "Context compacted." },
        {
          seq: 4,
          role: "assistant",
          ts: "2026-12-14T08:03:00.000Z",
          text: "Migration test fixed.",
        },
      ],
      usage: [
        {
          id: "web-u-1",
          ts: "2026-12-14T08:03:00.000Z",
          model: "claude-opus-4-6",
          input_uncached: 20_000,
          cache_read: 80_000,
          output: 4_000,
        },
      ],
    });

    await seed({
      conv_id: "sess-clean",
      harness: "pi",
      project: "docs-only",
      machine: "laptop",
      turns: [
        { seq: 1, role: "user", ts: "2026-12-14T09:00:00.000Z", text: "Read architecture notes." },
      ],
    });

    // Trigger one MCP call so `getMcpAnalytics` has live data.
    await fetch(`${srv.url}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
        "x-librarian-harness": "claude",
        "x-librarian-model": "opus-4.6",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_sessions", arguments: { query: "migration" } },
      }),
    });

    // listSessions + has_failed_tools filter.
    const allSessions = await api.listSessions();
    expect(allSessions.total_count).toBe(2);
    const failedOnly = await api.listSessions({ has_failed_tools: true });
    expect(failedOnly.sessions.map((s) => s.session_id)).toEqual([encodedId]);

    // searchSessions (FTS + exact + tool_ok=false).
    const fts = await api.searchSessions({ q: "timeout", scope: "tools", tool_ok: false });
    expect(fts.total_matches).toBe(1);

    // readSession on URL-encoded ID in BOTH `window` and `resume` modes (`opening_prompts` present!).
    const win = await api.readSession(encodedId, { mode: "window", from_seq: 1, to_seq: 4 });
    expect(win.turns).toHaveLength(4);
    const resume = await api.readSession(encodedId, { mode: "resume" });
    expect(resume.resumed_from).toBe("compaction");
    expect(resume.opening_prompts?.[0]?.text).toContain("Fix flaky migration test.");

    // titleSession (fallback since zero-AI default).
    const titled = await api.titleSession(encodedId);
    expect(titled.source).toBe("fallback");

    // Usage & MCP analytics.
    const usage = await api.getUsageAnalytics({ month: "2026-12" });
    expect(usage.overview.calls).toBe(1);
    const mcp = await api.getMcpAnalytics({ month: "2026-12" });
    expect(mcp.overview.total_calls).toBe(1);

    // Primer get/save + >2048-byte rejection.
    expect((await api.getPrimer()).addendum).toBe("");
    const savedPrimer = await api.savePrimer("Always use pnpm.");
    expect(savedPrimer.addendum).toBe("Always use pnpm.");
    await expect(api.savePrimer("x".repeat(2049))).rejects.toMatchObject({ status: 400 });

    // Pricing get/save.
    const pricingBefore = await api.getPricing();
    expect(Object.keys(pricingBefore.defaults).length).toBeGreaterThan(0);
    const pricingAfter = await api.savePricing({
      "qwen3.8-flash-next": { inputUncached: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.2 },
    });
    expect(pricingAfter.overrides["qwen3.8-flash-next"]?.output).toBe(0.2);

    // Shelf settings get/save.
    expect((await api.getSettings()).retention_days).toBeNull();
    expect(
      (await api.saveSettings({ summaries_enabled: true, retention_days: 90 })).retention_days,
    ).toBe(90);

    // Titler config get/save/clear.
    expect((await api.getTitlerConfig()).configured).toBe(false);
    expect(
      (
        await api.saveTitlerConfig({
          base_url: "http://marvin:8080/v1",
          model: "qwen3.8-flash-next",
        })
      ).configured,
    ).toBe(true);
    expect((await api.saveTitlerConfig({ clear: true })).configured).toBe(false);

    // Pairing code + device list + revoke.
    const pairCode = await api.createPairingCode();
    expect(pairCode.code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const exRes = await fetch(`${srv.url}/api/pairing/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairCode.code, label: "field-laptop" }),
    });
    const exJson = (await exRes.json()) as { device: { id: string } };
    expect((await api.getDevices()).devices).toHaveLength(1);
    expect((await api.revokeDevice(exJson.device.id)).revoked).toBe(true);

    // Hard delete URL-encoded session.
    expect((await api.deleteSession(encodedId)).deleted).toBe(true);
    expect((await api.listSessions()).total_count).toBe(1);

    // Logout clears session cookie.
    await api.logout();
    await expect(api.getAuthMe()).rejects.toMatchObject({ status: 401 });
  });
});
