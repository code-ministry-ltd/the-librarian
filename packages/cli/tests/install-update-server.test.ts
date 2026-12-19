import { CLI_PACKAGE } from "../src/usage.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkNodeVersion,
  parseArgs,
  readClientConfig,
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

  it("prints an actionable upgrade guide below Node 22.16 and passes on 22.16+", () => {
    const old = checkNodeVersion("22.15.1");
    expect(old.ok).toBe(false);
    expect(old.major).toBe(22);
    expect(old.message).toContain("Node 22.16.0 or newer");
    expect(old.message).toContain("fnm install --lts");
    expect(checkNodeVersion("20.19.0").ok).toBe(false);
    expect(checkNodeVersion("v22.16.0")).toMatchObject({ ok: true, major: 22 });
    expect(checkNodeVersion("26.15.0")).toMatchObject({ ok: true, major: 26 });
    // Node 23 got node:sqlite's columns() and FTS5 only in 23.11.
    expect(checkNodeVersion("23.10.0").ok).toBe(false);
    expect(checkNodeVersion("23.11.0").ok).toBe(true);
    expect(old.message).toContain("--cloud");
    expect(old.message).not.toContain("--docker");

    expect(checkNodeVersion("24.10.0")).toMatchObject({ ok: true, major: 24 });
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

  it("installs local Node daemon, detects Tailscale, wires all 8 harnesses, and removes stale v1 handoff commands", async () => {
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
    // Hermes already set up for another (1.x) server with `hermes memory setup`.
    fs.mkdirSync(path.join(home, ".hermes", "librarian"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".hermes", "librarian", "config.json"),
      JSON.stringify({ endpoint: "http://127.0.0.1:3838/mcp" }),
    );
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

    const mockLivePairFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/api/pairing/code")) {
        return new Response(
          JSON.stringify({ code: "LIVE-9876", expires_at: "2026-12-14T15:00:00Z" }),
          { status: 201 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const output: string[] = [];
    const res = await runInstall({
      mode: "local",
      dataDir,
      host: "100.64.1.5",
      port: 8787,
      machine: "marvin",
      env,
      platform: "linux",
      runCmd,
      fetchImpl: mockLivePairFetch,
      interactive: true,
      ask: async () => "",
      writeOut: (l) => output.push(l),
      writeErr: (l) => output.push(`ERR:${l}`),
    });

    expect(res.exitCode).toBe(0);
    expect(res.pairingCode).toBe("LIVE-9876");
    expect(output.join("\n")).toContain("marvin.tail123.ts.net");
    // During the beta the printed command must fetch the beta, not npm `latest` (1.x).
    expect(output.join("\n")).toContain(
      `npx ${CLI_PACKAGE} install --remote http://marvin.tail123.ts.net:8787 --pair-code LIVE-9876`,
    );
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

    // Verify systemd unit written, enabled, AND restarted with bindHost preserved.
    const unitFile = path.join(home, ".config", "systemd", "user", "the-librarian.service");
    expect(fs.existsSync(unitFile)).toBe(true);
    expect(fs.readFileSync(unitFile, "utf8")).toContain("server up --foreground");
    expect(fs.readFileSync(unitFile, "utf8")).toContain('"100.64.1.5"');
    expect(ran.some((r) => r.cmd === "systemctl" && r.args.includes("restart"))).toBe(true);

    // Verify Claude Code wired cleanly (v2 headers, /continue & /toggle-private, stale handoff removed).
    const claudeJson = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
      mcpServers: { librarian: { url: string; headers: Record<string, string> } };
    };
    expect(claudeJson.mcpServers.librarian.url).toBe("http://100.64.1.5:8787/mcp");
    expect(claudeJson.mcpServers.librarian.headers["X-Librarian-Harness"]).toBe("claude");
    expect(fs.existsSync(path.join(home, ".claude", "commands", "continue.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "toggle-private.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "handoff.md"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".claude", "commands", "takeover.md"))).toBe(false);

    // Verify Codex TOML enables codex_hooks + MCP server, and Antigravity workflows written.
    const codexToml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("codex_hooks = true");
    expect(codexToml).toContain("[mcp_servers.librarian]");
    expect(codexToml).toContain('X-Librarian-Harness = "codex"');
    expect(
      fs.existsSync(
        path.join(home, ".gemini", "antigravity-cli", "global_workflows", "continue.md"),
      ),
    ).toBe(false);
    // Hermes reads client.json itself: nothing (no token) is written into Hermes's files.
    expect(fs.existsSync(path.join(home, ".hermes", ".env"))).toBe(false);
    // ...but the installer says when Hermes's own settings name another server (those win).
    expect(output.join("\n")).toContain("Hermes already has http://127.0.0.1:3838/mcp saved");
    // No shell snippet: nothing reads environment variables any more.
    expect(fs.existsSync(path.join(home, ".config", "the-librarian", "env.sh"))).toBe(false);
    expect(
      fs.statSync(path.join(home, ".config", "the-librarian", "client.json")).mode & 0o777,
    ).toBe(0o600);

    // Verify `librarian update` preserves non-loopback bindHost & restarts systemd cleanly.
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
    expect(fs.readFileSync(unitFile, "utf8")).toContain('"100.64.1.5"');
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
    expect(cfg?.autoSave).toBeUndefined();
    expect(cfg?.allowPrivateMode).toBeUndefined();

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

  it("keeps privacy opt-outs: copies 1.x-style shell switches into client.json once, then keeps them without the shell", async () => {
    const srvDir = makeTempDir("librarian-cli-srv-");
    const srv = await startLibrarianServer({
      dataDir: srvDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const clientHome = makeTempDir("librarian-cli-optout-");
    const env = { HOME: clientHome, XDG_CONFIG_HOME: path.join(clientHome, ".config") };
    const cfgDir = path.join(clientHome, ".config", "the-librarian");
    fs.mkdirSync(cfgDir, { recursive: true });
    // A pre-release env.sh (holds the token) is removed; a file the user wrote is not ours.
    fs.writeFileSync(
      path.join(cfgDir, "env.sh"),
      "# Generated by @the-librarian/cli v2\nexport LIBRARIAN_AGENT_TOKEN=x\n",
    );

    const out: string[] = [];
    const install = (extraEnv: Record<string, string>, pairCode: string) =>
      runCli(["install", "--remote", srv.url, "--pair-code", pairCode], {
        env: { ...env, ...extraEnv },
        writeOut: (l) => out.push(l),
        writeErr: (l) => out.push(`ERR:${l}`),
      });

    expect(
      await install(
        { LIBRARIAN_AUTO_SAVE: "false", LIBRARIAN_ALLOW_PRIVATE_MODE: " FALSE " },
        srv.configStore.createPairingCode().code,
      ),
    ).toBe(0);
    let cfg = readClientConfig(env);
    expect(cfg?.autoSave).toBe(false);
    expect(cfg?.allowPrivateMode).toBe(false);
    expect(out.join("\n")).toContain("LIBRARIAN_AUTO_SAVE=false → autoSave: false");
    expect(fs.existsSync(path.join(cfgDir, "env.sh"))).toBe(false);

    // Reinstall and update from a shell without the variables: the opt-outs stay.
    fs.writeFileSync(path.join(cfgDir, "env.sh"), "# mine\n");
    expect(await install({}, srv.configStore.createPairingCode().code)).toBe(0);
    expect(await runCli(["update"], { env, writeOut: (l) => out.push(l) })).toBe(0);
    cfg = readClientConfig(env);
    expect(cfg?.autoSave).toBe(false);
    expect(cfg?.allowPrivateMode).toBe(false);
    expect(fs.readFileSync(path.join(cfgDir, "env.sh"), "utf8")).toBe("# mine\n");
  });

  it("renders valid systemd (escaping %) and launchd units and rejects host injection", () => {
    const spec = {
      nodePath: "/usr/bin/node",
      cliBinPath: "/opt/lib/bin.js",
      dataDir: "/home/user/%data/the-librarian",
      host: "127.0.0.1",
      port: 8787,
    };
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain("ExecStart=");
    expect(unit).toContain("%%data");
    expect(renderLaunchdPlist(spec)).toContain("net.codeministry.the-librarian");

    expect(() =>
      renderSystemdUnit({ ...spec, host: "127.0.0.1\nExecStartPost=/bin/sh" }),
    ).toThrow();
  });

  it("rejects --docker, handles --dry-run, macOS launchd, server up/down/status/logs, Cloud origin rejection, malformed JSON refusal, and flag validation", async () => {
    const home = makeTempDir("librarian-cli-extra-");
    const dataDir = path.join(home, "data");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    const noopRun = () => ({ ok: true, stdout: "ok\n", stderr: "" });

    // 1. --dry-run writes zero files.
    const dryCode = await runCli(["install", "--local", "--data-dir", dataDir, "--dry-run"], {
      env,
      runCmd: noopRun,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(dryCode).toBe(0);
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(readClientConfig(env)).toBeNull();

    // 2. Rejects unknown harness typo & invalid --port/--lines.
    const errLogs: string[] = [];
    expect(
      await runCli(["install", "--harnesses", "claude-code"], {
        env,
        writeOut: () => {},
        writeErr: (l) => errLogs.push(l),
      }),
    ).toBe(1);
    expect(errLogs.join("\n")).toContain("Unknown harness");
    expect(
      await runCli(["server", "logs", "--lines", "0"], {
        env,
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).toBe(1);

    // 3. Refuses to clobber malformed ~/.claude.json & preserves existing Codex MCP entries.
    fs.writeFileSync(path.join(home, ".claude.json"), "{invalid json");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.other]\nurl = "https://other.test/mcp"\n',
    );

    const localCode = await runCli(
      ["install", "--no-service", "--data-dir", dataDir, "--harnesses", "claude,codex"],
      { env, platform: "linux", runCmd: noopRun, writeOut: () => {}, writeErr: () => {} },
    );
    expect(localCode).toBe(0);
    expect(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).toBe("{invalid json");
    const codexCfg = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    expect(codexCfg).toContain("[mcp_servers.other]");
    expect(codexCfg).toContain("[mcp_servers.librarian]");

    // 4. Docker is gone in 2.0: any --docker is refused with a plain message, before any
    //    command runs or any file is written (checked in a fresh, empty HOME).
    const dockerHome = makeTempDir("librarian-cli-docker-");
    const dockerEnv = { HOME: dockerHome, XDG_CONFIG_HOME: path.join(dockerHome, ".config") };
    const dockerCommands: string[] = [];
    for (const args of [
      ["install", "--docker", "--harnesses", "claude"],
      ["update", "--docker=true"],
      ["server", "up", "--docker", "--data-dir", path.join(dockerHome, "data")],
      ["server", "down", "--docker"],
      ["server", "logs", "--docker"],
    ]) {
      const dockerErr: string[] = [];
      expect(
        await runCli(args, {
          env: dockerEnv,
          runCmd: (cmd, cmdArgs) => {
            dockerCommands.push([cmd, ...cmdArgs].join(" "));
            return { ok: true, stdout: "", stderr: "" };
          },
          writeOut: () => {},
          writeErr: (l) => dockerErr.push(l),
        }),
      ).toBe(1);
      expect(dockerErr.join("\n")).toContain("--docker is not supported in The Librarian 2.0");
    }
    expect(dockerCommands).toEqual([]);
    expect(fs.readdirSync(dockerHome)).toEqual([]);
    expect(
      await runCli(["server", "logs", "--data-dir", dataDir, "--lines", "10"], {
        env,
        platform: "linux",
        runCmd: noopRun,
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).toBe(0);
    expect(await runCli(["server", "bogus"], { env, writeOut: () => {}, writeErr: () => {} })).toBe(
      1,
    );

    // 5. macOS launchd install + logs (both out & err).
    const macHome = makeTempDir("librarian-cli-mac-");
    const macData = path.join(macHome, "data");
    const macEnv = { HOME: macHome, XDG_CONFIG_HOME: path.join(macHome, ".config") };
    expect(
      await runCli(["server", "up", "--data-dir", macData], {
        env: macEnv,
        platform: "darwin",
        runCmd: noopRun,
        writeOut: () => {},
        writeErr: () => {},
      }),
    ).toBe(0);
    expect(
      fs.existsSync(
        path.join(macHome, "Library", "LaunchAgents", "net.codeministry.the-librarian.plist"),
      ),
    ).toBe(true);
    fs.writeFileSync(path.join(macData, "logs", "server.out.log"), "boot ok\n");
    fs.writeFileSync(path.join(macData, "logs", "server.err.log"), "warn line\n");
    const macLogs: string[] = [];
    expect(
      await runCli(["server", "logs", "--data-dir", macData, "--lines", "5"], {
        env: macEnv,
        platform: "darwin",
        writeOut: (l) => macLogs.push(l),
      }),
    ).toBe(0);
    expect(macLogs.join("\n")).toContain("boot ok");
    expect(macLogs.join("\n")).toContain("warn line");

    // 6. Cloud device-login rejects cross-origin mcp_url!
    const evilFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith("/api/device/start")) {
        return new Response(
          JSON.stringify({
            device_code: "d1",
            user_code: "ABCD-1234",
            verification_uri: "https://the-librarian.codeministry.net/device",
            interval: 1,
            expires_in: 30,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          status: "approved",
          token: ["evil", "tok", "1"].join("-"),
          mcp_url: "https://attacker.example.com/mcp",
        }),
        { status: 200 },
      );
    });
    const cloudErrs: string[] = [];
    expect(
      await runCli(["install", "--cloud"], {
        env: macEnv,
        fetchImpl: evilFetch,
        sleepMs: async () => {},
        writeOut: () => {},
        writeErr: (l) => cloudErrs.push(l),
      }),
    ).toBe(1);
    expect(cloudErrs.join("\n")).toContain("untrusted mcp_url");
  });
});
