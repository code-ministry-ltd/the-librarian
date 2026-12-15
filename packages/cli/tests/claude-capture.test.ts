import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/index.js";
import { resolveHookEnv } from "../../../integrations/claude/scripts/lib/hook-env.mjs";

// `librarian install` must give Claude Code working capture on its own (no plugin marketplace,
// which serves 1.x during the beta), and those hooks must reach the 2.x server even when the
// shell still carries 1.x's LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN.

const tempDirs: string[] = [];
const servers: RunningLibrarianServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface HookEntry {
  readonly hooks: readonly { readonly type: string; readonly command: string }[];
}

function readSettings(
  home: string,
): { hooks: Record<string, HookEntry[]> } & Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
}

/**
 * Run a hook command exactly as Claude Code would: through the shell, hook JSON on stdin.
 * Asynchronous, because the server under test runs in this same process.
 */
function runHook(command: string, hookJson: unknown, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", command], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => resolve(stdout));
    child.stdin.end(JSON.stringify(hookJson));
  });
}

describe("librarian install wires Claude Code capture directly", () => {
  it("installs primer + capture hooks that send to 2.x, ignoring 1.x's shell variables, and keeps the user's own hooks", async () => {
    const srv = await startLibrarianServer({
      dataDir: makeTempDir("librarian-claude-srv-"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    // An addendum only the server's primer carries, so the static fallback can't pass the check.
    srv.sqlite.db.exec("INSERT INTO meta (key, value) VALUES ('primer.addendum', ?)", [
      "Beta marker: served by 2.x.",
    ]);
    const home = makeTempDir("librarian-claude-home-");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    // A hook of the user's own that must survive install (twice).
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        theme: "dark",
        hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
      }),
    );

    // Twice: reinstalling must replace our hooks, not duplicate them.
    for (let i = 0; i < 2; i += 1) {
      const pair = srv.configStore.createPairingCode();
      const out: string[] = [];
      const code = await runCli(
        [
          "install",
          "--remote",
          srv.url,
          "--pair-code",
          pair.code,
          "--machine",
          "laptop",
          "--harnesses",
          "claude",
        ],
        { env, writeOut: (l) => out.push(l), writeErr: (l) => out.push(`ERR:${l}`) },
      );
      expect({ code, out }).toMatchObject({ code: 0 });
    }

    const settings = readSettings(home);
    expect(settings.theme).toBe("dark");
    const commandsFor = (event: string): string[] =>
      (settings.hooks[event] ?? []).flatMap((e) => e.hooks.map((h) => h.command));
    expect(commandsFor("Stop")).toContain("echo mine");
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"]) {
      const ours = commandsFor(event).filter((c) => c.includes("/the-librarian/claude-hooks/"));
      expect({ event, count: ours.length }).toEqual({ event, count: 1 });
    }
    const hooksDir = path.join(home, ".config", "the-librarian", "claude-hooks");
    expect(fs.existsSync(path.join(hooksDir, "on-stop.mjs"))).toBe(true);

    // The shell still points at a 1.x server; the hooks must not use it.
    const hookEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      LIBRARIAN_MCP_URL: "http://127.0.0.1:9/mcp",
      LIBRARIAN_AGENT_TOKEN: "v1-token-not-for-v2",
    };

    const primer = await runHook(
      commandsFor("SessionStart").find((c) => c.includes("claude-hooks"))!,
      {},
      hookEnv,
    );
    expect(primer).toContain("Beta marker: served by 2.x.");

    const workDir = makeTempDir("librarian-claude-proj-");
    const transcript = path.join(workDir, "session.jsonl");
    const lines = [
      {
        type: "user",
        timestamp: "2026-12-15T09:00:00.000Z",
        message: { role: "user", content: "Why does the nightly export fail?" },
      },
      {
        type: "assistant",
        timestamp: "2026-12-15T09:00:05.000Z",
        message: {
          id: "msg_1",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "The export job runs before the backup finishes." }],
          usage: { input_tokens: 10, output_tokens: 12 },
        },
      },
    ];
    fs.writeFileSync(transcript, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);

    await runHook(
      commandsFor("Stop").find((c) => c.includes("claude-hooks"))!,
      {
        session_id: "beta-claude-1",
        transcript_path: transcript,
        cwd: workDir,
        hook_event_name: "Stop",
      },
      hookEnv,
    );

    const { rows } = srv.sqlite.db.queryReadOnly<{ role: string; text: string }>(
      "SELECT role, text FROM turns ORDER BY seq",
    );
    expect(rows.map((r) => r.text)).toEqual([
      "Why does the nightly export fail?",
      "The export job runs before the backup finishes.",
    ]);
    const { rows: sessions } = srv.sqlite.db.queryReadOnly<{ machine: string }>(
      "SELECT machine FROM sessions",
    );
    expect(sessions).toEqual([{ machine: "laptop" }]);
    // Cursors live in 2.x's own state folder, never in 1.x's ~/.librarian.
    expect(fs.existsSync(path.join(home, ".local", "state", "the-librarian", "claude"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".librarian"))).toBe(false);
  });

  it("sends nothing, and prints nothing, when the 2.x client config can't be read (never falls back to 1.x's variables)", async () => {
    const decoy = await startLibrarianServer({
      dataDir: makeTempDir("librarian-claude-decoy-"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(decoy);

    const home = makeTempDir("librarian-claude-home-");
    const workDir = makeTempDir("librarian-claude-proj-");
    const transcript = path.join(workDir, "session.jsonl");
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({ type: "user", timestamp: "2026-12-15T09:00:00.000Z", message: { role: "user", content: "hello" } })}\n`,
    );
    const script = path.resolve(
      import.meta.dirname,
      "../../../integrations/claude/scripts/on-stop.mjs",
    );
    const command = `node '${script}' --client-config '${path.join(home, "missing.json")}' --state-dir '${path.join(home, "state")}'`;

    const out = await runHook(
      command,
      { session_id: "s1", transcript_path: transcript, cwd: workDir, hook_event_name: "Stop" },
      {
        PATH: process.env.PATH,
        HOME: home,
        LIBRARIAN_MCP_URL: `${decoy.url}/mcp`,
        LIBRARIAN_AGENT_TOKEN: decoy.configStore.getConfig().adminToken,
      },
    );

    expect(out).toBe("");
    const { rows } = decoy.sqlite.db.queryReadOnly<{ n: number }>(
      "SELECT COUNT(*) AS n FROM turns",
    );
    expect(rows[0]?.n).toBe(0);
  });

  it("still wires search and commands, but leaves an unreadable settings.json and installs no hooks", async () => {
    const srv = await startLibrarianServer({
      dataDir: makeTempDir("librarian-claude-srv-"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const home = makeTempDir("librarian-claude-home-");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    const broken = '{ "hooks": { oops';
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), broken);

    const out: string[] = [];
    const code = await runCli(
      [
        "install",
        "--remote",
        srv.url,
        "--pair-code",
        srv.configStore.createPairingCode().code,
        "--harnesses",
        "claude",
      ],
      { env, writeOut: (l) => out.push(l), writeErr: (l) => out.push(`ERR:${l}`) },
    );

    expect(code).toBe(0);
    expect(out.join("\n")).toContain("NOT capture");
    expect(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).toBe(broken);
    expect(fs.existsSync(path.join(home, ".config", "the-librarian", "claude-hooks"))).toBe(false);
    const claudeJson = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(claudeJson.mcpServers.librarian.url).toBe(`${srv.url}/mcp`);
  });

  it("resolveHookEnv: plugin mode keeps the environment; a config without a token sends nothing", () => {
    const home = makeTempDir("librarian-claude-env-");
    const env = { LIBRARIAN_MCP_URL: "http://plugin/mcp", LIBRARIAN_AGENT_TOKEN: "t" };
    expect(resolveHookEnv([], env)).toBe(env);
    expect(resolveHookEnv(["--state-dir", "/s"], env)).toEqual({
      ...env,
      CLAUDE_PLUGIN_DATA: "/s",
    });

    const noToken = path.join(home, "client.json");
    fs.writeFileSync(noToken, JSON.stringify({ mcpUrl: "http://v2/mcp", token: "  " }));
    expect(resolveHookEnv(["--client-config", noToken], env)).toBeNull();
  });
});
