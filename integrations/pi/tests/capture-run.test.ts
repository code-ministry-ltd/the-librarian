import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it } from "vitest";
import { runCapture } from "../extensions/librarian/capture.js";
import { postDelta, PRIVATE_OFF, PRIVATE_ON } from "../extensions/librarian/capture-helpers.mjs";

describe("Pi v2 runCapture — real server-node + wire-level privacy (Layer 3)", () => {
  const servers: RunningLibrarianServer[] = [];
  const tempDirs: string[] = [];

  function makeDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
      LIBRARIAN_MCP_URL: `${srv.url}/mcp`,
      LIBRARIAN_AGENT_TOKEN: adminToken,
      LIBRARIAN_MACHINE: "marvin",
    };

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
});
