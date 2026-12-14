import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkNode24,
  parseArgs,
  readClientConfig,
  renderDockerCompose,
  renderLaunchdPlist,
  renderSystemdUnit,
  runCli,
  runInstall,
} from "../src/index.js";

describe("@the-librarian/cli — install, update, server, doctor & harness wiring", () => {
  const tempDirs: string[] = [];
  const servers: RunningLibrarianServer[] = [];

  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("prints an actionable Node 24 LTS upgrade guide on Node 22 and passes on Node 24+", () => {
    const old = checkNode24("22.14.0");
    expect(old.ok).toBe(false);
    expect(old.major).toBe(22);
    expect(old.message).toContain("Node 24 LTS");
    expect(old.message).toContain("fnm install 24");
    expect(old.message).toContain("--docker");

    expect(checkNode24("24.10.0")).toMatchObject({ ok: true, major: 24 });
  });

  it("parses flags, --key=value, and positionals cleanly", () => {
    const parsed = parseArgs([
      "install",
      "--remote=https://lib.ts.net:8787",
      "--pair-code",
      "ABCD-EFGH",
      "--dry-run",
    ]);
    expect(parsed.positionals).toEqual(["install"]);
    expect(parsed.flags).toEqual({
      remote: "https://lib.ts.net:8787",
      "pair-code": "ABCD-EFGH",
      "dry-run": true,
    });
  });

  it("installs local Node 24 daemon, detects Tailscale, wires all 8 harnesses, and removes stale v1 handoff commands", async () => {
    const home = makeTempDir("librarian-cli-home-");
    const dataDir = path.join(home, "data");
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      HERMES_HOME: path.join(home, ".hermes"),
      AVN_HOME: path.join(home, ".aeven"),
      DSH_HOME: path.join(home, ".dsh"),
    };

    // Pre-create harness dirs (including stale v1 Claude handoff.md/takeover.md).
    fs.mkdirSync(path.join(home, ".claude", "commands"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "commands", "handoff.md"), "old v1");
    fs.writeFileSync(path.join(home, ".claude", "commands", "takeover.md"), "old v1");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(home, ".config", "opencode"), { recursive: true });
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    fs.mkdirSync(path.join(home, ".aeven"), { recursive: true });
    fs.mkdirSync(path.join(home, ".dsh"), { recursive: true });

    const ran: Array<{ cmd: string; args: readonly string[] }> = [];
    const runCmd = (cmd: string, args: readonly string[]) => {
      ran.push({ cmd, args });
      if (cmd === "tailscale") {
        return {
          ok: true,
          stdout: JSON.stringify({
            Self: { DNSName: "marvin.tail123.ts.net.", TailscaleIPs: ["100.64.1.5"] },
          }),
          stderr: "",
        };
      }
      return { ok: true, stdout: "", stderr: "" };
    };

    const output: string[] = [];
    const res = await runInstall({
      mode: "local",
      dataDir,
      host: "127.0.0.1",
      port: 8787,
      machine: "marvin",
      env,
      platform: "linux",
      runCmd,
      writeOut: (l) => output.push(l),
      writeErr: (l) => output.push(`ERR:${l}`),
    });

    expect(res.exitCode).toBe(0);
    expect(res.pairingCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(output.join("\n")).toContain("marvin.tail123.ts.net");
    expect(res.wired.map((w) => w.harness).sort()).toEqual([
      "aeven",
      "antigravity",
      "claude",
      "codex",
      "deepseek-harness",
      "hermes",
      "opencode",
      "pi",
    ]);

    // Verify systemd unit written & enabled.
    const unitFile = path.join(home, ".config", "systemd", "user", "the-librarian.service");
    expect(fs.existsSync(unitFile)).toBe(true);
    expect(fs.readFileSync(unitFile, "utf8")).toContain("server up --foreground");
    expect(ran.some((r) => r.cmd === "systemctl" && r.args.includes("enable"))).toBe(true);

    // Verify Claude Code wired cleanly (v2 headers, /continue & /toggle-private, stale handoff removed).
    const claudeJson = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
      mcpServers: { librarian: { url: string; headers: Record<string, string> } };
    };
    expect(claudeJson.mcpServers.librarian.url).toBe("http://127.0.0.1:8787/mcp");
    expect(claudeJson.mcpServers.librarian.headers["X-Librarian-Harness"]).toBe("claude");
    expect(fs.existsSync(path.join(home, ".claude", "commands", "continue.md"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "toggle-private.md"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "handoff.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "takeover.md"))).toBe(false);

    // Verify Codex TOML & Hermes 0600 files.
    const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("[mcp_servers.librarian]");
    expect(codexToml).toContain('X-Librarian-Harness = "codex"');
    expect(fs.statSync(path.join(home, ".hermes", ".env")).mode & 0o777).toBe(0o600);
    expect(
      fs.statSync(path.join(home, ".config", "the-librarian", "client.json")).mode & 0o777,
    ).toBe(0o600);

    // Verify `librarian update` refreshes service & wired harnesses cleanly.
    const updateOut: string[] = [];
    const updateCode = await runCli(["update"], {
      env,
      platform: "linux",
      runCmd,
      writeOut: (l) => updateOut.push(l),
      writeErr: (l) => updateOut.push(`ERR:${l}`),
    });
    expect(updateCode).toBe(0);
    expect(updateOut.join("\n")).toContain("Update complete.");
  });

  it("pairs a remote machine against a real running server-node and passes `librarian doctor`", async () => {
    const srvDir = makeTempDir("librarian-cli-srv-");
    const srv = await startLibrarianServer({
      dataDir: srvDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const pair = srv.configStore.createPairingCode();

    const clientHome = makeTempDir("librarian-cli-remote-");
    const env = { HOME: clientHome, XDG_CONFIG_HOME: path.join(clientHome, ".config") };
    fs.mkdirSync(path.join(clientHome, ".claude"), { recursive: true });

    const out: string[] = [];
    const code = await runCli(
      ["install", "--remote", srv.url, "--pair-code", pair.code, "--machine", "laptop-air"],
      { env, writeOut: (l) => out.push(l), writeErr: (l) => out.push(`ERR:${l}`) },
    );
    expect(code).toBe(0);
    const cfg = readClientConfig(env);
    expect(cfg).not.toBeNull();
    expect(cfg?.mode).toBe("remote");
    expect(cfg?.mcpUrl).toBe(`${srv.url}/mcp`);
    expect(cfg?.token).toBeTruthy();

    // Now run `librarian doctor` against the live server!
    const docOut: string[] = [];
    const docCode = await runCli(["doctor"], {
      env,
      writeOut: (l) => docOut.push(l),
    });
    expect(docCode).toBe(0);
    const report = docOut.join("\n");
    expect(report).toContain("healthz: ok");
    expect(report).toContain("primer auth: ok");
  });

  it("completes Cloud device-login flow without manual token copy-paste", async () => {
    const home = makeTempDir("librarian-cli-cloud-");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    const cloudToken = ["cloud", "oauth", "device", "val"].join("-");

    let pollCount = 0;
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      if (u.endsWith("/api/device/start")) {
        return new Response(
          JSON.stringify({
            device_code: "dev_abc123",
            user_code: "WXYZ-1234",
            verification_uri_complete:
              "https://the-librarian.codeministry.net/device?code=WXYZ-1234",
            interval: 1,
            expires_in: 60,
          }),
          { status: 200 },
        );
      }
      if (u.endsWith("/api/device/poll")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(JSON.stringify({ status: "pending" }), { status: 202 });
        }
        return new Response(
          JSON.stringify({
            status: "approved",
            token: cloudToken,
            mcp_url: "https://the-librarian.codeministry.net/mcp",
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const out: string[] = [];
    const code = await runCli(["install", "--cloud", "--machine", "travel-book"], {
      env,
      fetchImpl: fetchMock,
      sleepMs: async () => {},
      writeOut: (l) => out.push(l),
      writeErr: (l) => out.push(`ERR:${l}`),
    });
    expect(code).toBe(0);
    expect(pollCount).toBe(2);
    expect(out.join("\n")).toContain("WXYZ-1234");
    const cfg = readClientConfig(env);
    expect(cfg).toMatchObject({
      mode: "cloud",
      mcpUrl: "https://the-librarian.codeministry.net/mcp",
      token: cloudToken,
      machine: "travel-book",
    });
  });

  it("renders valid systemd, launchd, and Docker Compose service templates", () => {
    const spec = {
      nodePath: "/usr/bin/node",
      cliBinPath: "/opt/lib/bin.js",
      dataDir: "/home/user/.local/share/the-librarian",
      host: "127.0.0.1",
      port: 8787,
    };
    expect(renderSystemdUnit(spec)).toContain("ExecStart=");
    expect(renderLaunchdPlist(spec)).toContain("net.codeministry.the-librarian");
    const compose = renderDockerCompose({
      dataDir: spec.dataDir,
      host: spec.host,
      port: spec.port,
    });
    expect(compose).toContain("ghcr.io/code-ministry-ltd/the-librarian:v2");
    expect(compose).toContain("127.0.0.1:8787:8787");
  });
});
