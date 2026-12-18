import { vi } from "vitest";
import { boundaries } from "../../_shared/privacy-fixture.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it } from "vitest";
import { registerCaptureHook, runCapture } from "../extensions/librarian/capture.js";
import { postDelta, PRIVATE_OFF, PRIVATE_ON } from "../extensions/librarian/capture-helpers.mjs";

describe("Pi v2 runCapture — real server-node + wire-level privacy (Layer 3)", () => {
  const servers: RunningLibrarianServer[] = [];
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  /** An environment whose LIBRARIAN_CONFIG names a fresh client.json holding `settings`. */
  function configEnv(settings: Record<string, unknown>): Record<string, string> {
    const dir = makeDir("librarian-pi-client-");
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify(settings));
    return { LIBRARIAN_CONFIG: file, XDG_STATE_HOME: path.join(dir, "state") };
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("captures a public session_compact boundary and suppresses a private one", async () => {
    const srv = await startLibrarianServer({
      dataDir: makeDir("pi-server-"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const home = makeDir("pi-boundary-");
    const callbacks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
    const api = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) =>
        callbacks.set(name, handler),
    };
    registerCaptureHook(api as unknown as Parameters<typeof registerCaptureHook>[0], home, {
      configured: true,
      autoSave: true,
      mcpUrl: srv.url + "/mcp",
      token: srv.configStore.getConfig().adminToken,
      machine: "desk",
      allowPrivateMode: true,
    });
    const ctx = { cwd: home, sessionManager: { getSessionId: () => "pi-boundary" } };
    const compact = (ts: string) =>
      callbacks.get("session_compact")!(
        { compactionEntry: { timestamp: ts, summary: "hidden" } },
        ctx,
      );
    await compact("2026-12-16T10:00:00Z");
    vi.stubEnv("XDG_STATE_HOME", home);
    boundaries(process.env, "pi", "pi-boundary", 1);
    await compact("2026-12-16T11:00:00Z");
    expect(srv.sqlite.db.exec("SELECT role,text FROM turns").rows).toEqual([
      { role: "compaction", text: "Session compacted" },
    ]);
  });

  it("captures Pi turns, failed tool breadcrumbs, usage/cost, strips private spans on wire, and deduplicates retries", async () => {
    const srvDir = makeDir("librarian-pi-srv-");
    const srv = await startLibrarianServer({
      dataDir: srvDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const adminToken = srv.configStore.getConfig().adminToken;

    const workDir = makeDir("librarian-pi-work-");
    const repoDir = path.join(workDir, "marvin-ops");
    const dataDir = path.join(workDir, "pi-data");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const sent: Array<{ raw: string; payload: Record<string, unknown> }> = [];
    let failPrivOnce = true;
    const spyPost = async (url: string, payload: unknown, token: string) => {
      const rec = payload as Record<string, unknown>;
      sent.push({ raw: JSON.stringify(payload), payload: rec });
      if (rec.is_private === true && failPrivOnce) {
        failPrivOnce = false;
        return { ok: false, status: 500, body: null };
      }
      return postDelta(url, payload, token);
    };

    const fakeSecret = ["sk", "proj", "pitestsecret9876543210abc"].join("-");
    const convId = "pi-real-session-77";
    const tsBase = Date.UTC(2026, 11, 14, 10, 0, 0);
    const messages = [
      { role: "user", content: `Deploy with ${fakeSecret}`, timestamp: tsBase },
      {
        role: "assistant",
        id: "m1",
        provider: "llama-swap",
        model: "qwen3.8-flash-next",
        timestamp: tsBase + 1000,
        content: [{ type: "text", text: "Deploying now." }],
        usage: { input: 300, cacheRead: 2000, cacheWrite: 0, output: 40, cost: { total: 0 } },
      },
      { role: "user", content: `${PRIVATE_ON} secret personal tax note`, timestamp: tsBase + 2000 },
      {
        role: "assistant",
        id: "m_priv",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        timestamp: tsBase + 3000,
        content: [{ type: "text", text: "Private tax answer" }],
        usage: { input: 500, cacheRead: 1500, cacheWrite: 100, output: 80, cost: { total: 0.01 } },
      },
      { role: "user", content: PRIVATE_OFF, timestamp: tsBase + 4000 },
    ];

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken, machine: "marvin" }),
    };

    boundaries(env, "pi", convId, tsBase + 2000, tsBase + 4000);
    // First attempt fails on the second (private usage) POST -> cursor held.
    const r1 = await runCapture(
      { convId, messages, env, cwd: repoDir, ended: true },
      { dataDir, post: spyPost },
    );
    expect(r1.posted).toBe(false);
    expect(r1.skipped).toBe("not-acked");

    // Retry succeeds cleanly with ZERO duplicate turns in SQLite!
    const r2 = await runCapture(
      { convId, messages, env, cwd: repoDir, ended: true },
      { dataDir, post: spyPost },
    );
    expect(r2.posted).toBe(true);

    for (const item of sent) {
      expect(item.raw).not.toContain(fakeSecret);
      expect(item.raw).not.toContain("secret personal tax note");
      expect(item.raw).not.toContain("Private tax answer");
    }
    const privReq = sent.find((s) => s.payload.is_private === true);
    expect(privReq).toBeTruthy();
    expect(privReq!.raw).not.toContain(convId);
    expect(privReq!.raw).not.toContain("marvin-ops");

    const authHeaders = { authorization: `Bearer ${adminToken}` };
    const win = (await (
      await fetch(`${srv.url}/api/sessions/${convId}?mode=window`, { headers: authHeaders })
    ).json()) as { turns: Array<{ role: string }> };
    expect(win.turns).toHaveLength(2); // user + assistant (NOT duplicated on retry!)

    const usage = (await (
      await fetch(`${srv.url}/api/analytics/usage?month=2026-12`, { headers: authHeaders })
    ).json()) as { overview: { input_uncached: number; private_calls: number } };
    expect(usage.overview.input_uncached).toBe(800);
    expect(usage.overview.private_calls).toBe(1);

    // .librarianignore opts repo out cleanly.
    fs.writeFileSync(path.join(repoDir, ".librarianignore"), "*\n");
    const ignored = await runCapture(
      { convId: "pi-ignored", messages, env, cwd: repoDir },
      { dataDir, post: spyPost },
    );
    expect(ignored).toEqual({ posted: false, skipped: "ignored-project" });
  });

  it("fails closed on privacy when a [librarian:private=on] turn with usage hits HTTP 503, honours auto-save/compliance/ended-private, and avoids private usage ID collisions", async () => {
    const workDir = makeDir("librarian-pi-privacy-");
    const dataDir = path.join(workDir, "pi-data");
    const settings = {
      mcpUrl: "http://127.0.0.1:3847/mcp",
      token: ["pi", "priv", "val"].join("-"),
      machine: "marvin",
    };
    const env = configEnv(settings);

    const sent: Array<{ raw: string; payload: Record<string, unknown> }> = [];
    let nextStatus = 503;
    const mockPost = async (_url: string, payload: unknown) => {
      const rec = payload as Record<string, unknown>;
      sent.push({ raw: JSON.stringify(payload), payload: rec });
      const status = nextStatus;
      nextStatus = 200;
      return { ok: status >= 200 && status < 300, status, body: null };
    };

    boundaries(env, "pi", "priv-outage-sess", 1);
    // 1. Turn 1 enters private mode WITH usage and hits HTTP 503 -> must persist private:true fail-closed!
    const rFail = await runCapture(
      {
        convId: "priv-outage-sess",
        messages: [
          { role: "user", content: `${PRIVATE_ON} private health note` },
          {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Understood." }],
            usage: { input: 100, output: 20 },
          },
        ],
        env,
      },
      { dataDir, post: mockPost },
    );
    expect(rFail.posted).toBe(false);

    // 2. Turn 2 (server recovered, no repeated marker) MUST stay private (prose stripped, only anonymous usage)!
    const rNext = await runCapture(
      {
        convId: "priv-outage-sess",
        messages: [
          { role: "user", content: "SUPER_SECRET_FOLLOWUP_WITHOUT_MARKER" },
          {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Private answer 2" }],
            usage: { input: 150, output: 30 },
          },
        ],
        env,
      },
      { dataDir, post: mockPost },
    );
    expect(rNext.posted).toBe(true);

    // 3. Turn 3 (still private, also no id/timestamp) must generate a DISTINCT SHA-256 usage ID!
    const rThird = await runCapture(
      {
        convId: "priv-outage-sess",
        messages: [
          { role: "user", content: "Another private message" },
          {
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Private answer 3" }],
            usage: { input: 180, output: 35 },
          },
        ],
        env,
      },
      { dataDir, post: mockPost },
    );
    expect(rThird.posted).toBe(true);

    // 4. `ended: true` on a private-only session must NEVER transmit conv_id/project.
    const rEnd = await runCapture(
      { convId: "priv-outage-sess", messages: [], env, ended: true },
      { dataDir, post: mockPost },
    );
    expect(rEnd).toEqual({ posted: false, skipped: "no-new-turns" });

    for (const item of sent) {
      expect(item.raw).not.toContain("priv-outage-sess");
      expect(item.raw).not.toContain("SUPER_SECRET_FOLLOWUP_WITHOUT_MARKER");
      expect(item.raw).not.toContain("Private answer");
      expect(item.payload.is_private).toBe(true);
    }
    const u2 = (sent[1]!.payload.usage as Array<{ id: string }>)[0]!.id;
    const u3 = (sent[2]!.payload.usage as Array<{ id: string }>)[0]!.id;
    expect(u2).not.toBe(u3);

    // 5. `autoSave: false` in client.json skips all capture.
    const off = await runCapture(
      {
        convId: "autosave-off",
        messages: [{ role: "user", content: "Hello" }],
        env: configEnv({ ...settings, autoSave: false }),
      },
      { dataDir, post: mockPost },
    );
    expect(off).toEqual({ posted: false, skipped: "auto-save-off" });

    // 6. `allowPrivateMode: false` in client.json captures turns despite the marker.
    const complianceSent: Array<Record<string, unknown>> = [];
    const rComp = await runCapture(
      {
        convId: "compliance-sess",
        messages: [{ role: "user", content: `${PRIVATE_ON} audited work` }],
        env: configEnv({ ...settings, allowPrivateMode: false }),
      },
      {
        dataDir,
        post: async (_u, p) => {
          complianceSent.push(p as Record<string, unknown>);
          return { ok: true, status: 200, body: null };
        },
      },
    );
    expect(rComp.posted).toBe(true);
    expect(complianceSent).toHaveLength(1);
    expect(complianceSent[0]?.conv_id).toBe("compliance-sess");
  });
});
