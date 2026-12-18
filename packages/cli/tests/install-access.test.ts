import { CLI_PACKAGE } from "../src/usage.js";
// `librarian install` on the server machine: who can connect, what it prints, and which token
// this machine's harnesses get. Runs the real installer against a real config store; only the
// external commands (tailscale, systemctl) and the running server's pairing endpoint are faked.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openConfigStore } from "@the-librarian/server-node/config";
import { afterEach, describe, expect, it } from "vitest";
import { accessForHost, askAccess, lanIPv4 } from "../src/access.js";
import { readClientConfig, runCli, runInstall } from "../src/index.js";

const TAILSCALE = { available: true, dnsName: "marvin.tail123.ts.net", ipv4: "100.64.1.5" };
const NO_TAILSCALE = { available: false, dnsName: null, ipv4: null };

/** Answers questions in order, recording each one. */
function scriptedAsk(answers: string[]) {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q: string) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
  };
}

describe("choosing who can reach the server", () => {
  it("recommends Tailscale first when it is running, and Enter picks it", async () => {
    const lines: string[] = [];
    const { ask } = scriptedAsk([""]);
    const choice = await askAccess(
      ask,
      (l) => lines.push(l),
      TAILSCALE,
      () => "192.168.1.20",
    );
    expect(choice).toEqual({
      kind: "tailscale",
      bindHost: "100.64.1.5",
      publicHost: "marvin.tail123.ts.net",
    });
    expect(lines.join("\n")).toContain("1) From my other machines over Tailscale");
    expect(lines.join("\n")).toContain("(recommended)");
    expect(lines.join("\n")).toContain("4) I'll enter the address to listen on");
  });

  it("without Tailscale: suggests it, defaults to this machine only, and warns before the open network", async () => {
    const lines: string[] = [];
    const local = await askAccess(scriptedAsk([""]).ask, (l) => lines.push(l), NO_TAILSCALE);
    expect(local).toEqual({ kind: "local", bindHost: "127.0.0.1", publicHost: "127.0.0.1" });
    expect(lines.join("\n")).toContain("Tip: Tailscale");

    // Declining the network warning changes nothing.
    expect(await askAccess(scriptedAsk(["2", "n"]).ask, () => {}, NO_TAILSCALE)).toBeNull();
    const network = await askAccess(
      scriptedAsk(["2", "yes"]).ask,
      () => {},
      NO_TAILSCALE,
      () => "192.168.1.20",
    );
    expect(network).toEqual({
      kind: "network",
      bindHost: "0.0.0.0",
      publicHost: "192.168.1.20",
    });
  });

  it("takes an address typed by the user (another VPN), re-asking after a bad menu answer", async () => {
    const lines: string[] = [];
    const custom = await askAccess(
      scriptedAsk(["9", "4", " 10.8.0.2 "]).ask,
      (l) => lines.push(l),
      TAILSCALE,
    );
    expect(custom).toEqual({ kind: "custom", bindHost: "10.8.0.2", publicHost: "10.8.0.2" });
    expect(lines).toContain("Please enter a number from 1 to 4.");

    // A bad typed address is asked again rather than ending the install.
    const retried: string[] = [];
    const typed = await askAccess(
      scriptedAsk(["4", "a b", "10.8.0.3"]).ask,
      (l) => retried.push(l),
      TAILSCALE,
    );
    expect(typed?.bindHost).toBe("10.8.0.3");
    expect(retried.join("\n")).toContain("Invalid bind host");
  });

  it("on a reinstall, Enter keeps the earlier address with no new questions", async () => {
    const { ask, asked } = scriptedAsk([""]);
    const kept = await askAccess(
      ask,
      () => {},
      TAILSCALE,
      () => "192.168.1.20",
      "0.0.0.0",
    );
    expect(kept).toEqual({ kind: "network", bindHost: "0.0.0.0", publicHost: "192.168.1.20" });
    expect(asked).toEqual(["Choose 1-4 [3]: "]);
    const wg = await askAccess(scriptedAsk([""]).ask, () => {}, TAILSCALE, undefined, "10.8.0.2");
    expect(wg).toMatchObject({ kind: "custom", bindHost: "10.8.0.2" });
  });

  it("treats loopback, wildcard and the Tailscale address the same however they are given", () => {
    for (const host of ["127.0.0.1", "localhost", "::1"]) {
      expect(accessForHost(host, TAILSCALE).kind).toBe("local");
    }
    expect(accessForHost("0.0.0.0", TAILSCALE, () => "192.168.1.20")).toMatchObject({
      kind: "network",
      publicHost: "192.168.1.20",
    });
    expect(accessForHost("100.64.1.5", TAILSCALE).publicHost).toBe("marvin.tail123.ts.net");
    // Saved Tailscale address while Tailscale is down: kept as typed, not lost.
    expect(accessForHost("100.64.1.5", NO_TAILSCALE)).toMatchObject({
      kind: "custom",
      publicHost: "100.64.1.5",
    });
  });

  it("finds a LAN address, skipping loopback and Tailscale's range", () => {
    expect(
      lanIPv4({
        lo: [{ address: "127.0.0.1", family: "IPv4", internal: true } as never],
        tailscale0: [{ address: "100.101.1.2", family: "IPv4", internal: false } as never],
        docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false } as never],
        virbr0: [{ address: "192.168.122.1", family: "IPv4", internal: false } as never],
        eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false } as never],
      }),
    ).toBe("192.168.1.20");
  });
});

describe("librarian install on the server machine", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function setup(tailscale: boolean) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-access-"));
    tempDirs.push(home);
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    const runCmd = (cmd: string) => {
      if (cmd === "tailscale") {
        return tailscale
          ? {
              ok: true,
              stdout: JSON.stringify({
                Self: { DNSName: "marvin.tail123.ts.net.", TailscaleIPs: ["100.64.1.5"] },
              }),
              stderr: "",
            }
          : { ok: false, stdout: "", stderr: "not found" };
      }
      return { ok: true, stdout: "", stderr: "" };
    };
    const pairingRequests: string[] = [];
    let failFirst = 2; // the service is still starting for the first two requests
    const fetchImpl = (async (input: string | URL | Request) => {
      pairingRequests.push(String(input));
      if (failFirst-- > 0) throw new TypeError("fetch failed: ECONNREFUSED");
      return new Response(
        JSON.stringify({
          code: "ABCD-1234",
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        }),
        { status: 201 },
      );
    }) as typeof fetch;
    return { home, env, runCmd, fetchImpl, pairingRequests };
  }

  it("asks, binds to Tailscale, prints both URLs, the admin token and a pairing command, and gives this machine a device token", async () => {
    const { home, env, runCmd, fetchImpl, pairingRequests } = setup(true);
    const dataDir = path.join(home, "data");
    const lines: string[] = [];
    const res = await runInstall({
      mode: "local",
      dataDir,
      harnessesRaw: "claude",
      env,
      platform: "linux",
      runCmd,
      fetchImpl,
      sleepMs: async () => {},
      interactive: true,
      ask: scriptedAsk([""]).ask,
      writeOut: (l) => lines.push(l),
      writeErr: (l) => lines.push(`ERR:${l}`),
    });
    expect(res.exitCode).toBe(0);

    const text = lines.join("\n");
    const store = openConfigStore(dataDir);
    const adminToken = store.getConfig().adminToken;
    expect(text).toContain("Dashboard:       http://marvin.tail123.ts.net:8787");
    expect(text).toContain("MCP server URL:  http://marvin.tail123.ts.net:8787/mcp");
    expect(text).toContain(`Admin token:     ${adminToken}`);
    expect(text).toContain(`npx ${CLI_PACKAGE} admin-token`);
    expect(text).toContain(
      `npx ${CLI_PACKAGE} install --remote http://marvin.tail123.ts.net:8787 --pair-code ABCD-1234`,
    );
    expect(text).toMatch(/this code works once, for (9|10) minutes/);
    // Retried while the service started, then got a code.
    expect(pairingRequests).toEqual(Array(3).fill("http://100.64.1.5:8787/api/pairing/code"));

    // Listens on the Tailscale address; this machine connects to it directly.
    const unit = fs.readFileSync(
      path.join(home, ".config", "systemd", "user", "the-librarian.service"),
      "utf8",
    );
    expect(unit).toContain('"100.64.1.5"');
    const cfg = readClientConfig(env)!;
    expect(cfg.mcpUrl).toBe("http://100.64.1.5:8787/mcp");
    expect(cfg.bindHost).toBe("100.64.1.5");

    // Harnesses here get a device token, never the admin token.
    expect(cfg.token).not.toBe(adminToken);
    expect(store.verifyToken(cfg.token)).toMatchObject({ valid: true, kind: "device" });

    // Reinstalling from a script (no terminal, no flags): same address, same device token,
    // no second device, and the admin token is not printed.
    const again: string[] = [];
    const res2 = await runInstall({
      mode: "local",
      dataDir,
      harnessesRaw: "claude",
      env,
      platform: "linux",
      runCmd,
      fetchImpl,
      sleepMs: async () => {},
      interactive: false,
      writeOut: (l) => again.push(l),
      writeErr: (l) => again.push(`ERR:${l}`),
    });
    expect(res2.exitCode).toBe(0);
    expect(readClientConfig(env)?.token).toBe(cfg.token);
    expect(readClientConfig(env)?.bindHost).toBe("100.64.1.5");
    expect(openConfigStore(dataDir).listDevices()).toHaveLength(1);
    expect(again.join("\n")).not.toContain(adminToken);
    expect(again.join("\n")).toContain("not shown, because this isn't an interactive terminal");
    // No pairing code is fetched or printed without a person at a terminal.
    expect(again.join("\n")).not.toContain("ABCD-1234");
    expect(pairingRequests).toHaveLength(3);

    // `librarian admin-token` shows it again on this machine.
    const shown: string[] = [];
    expect(await runCli(["admin-token"], { env, writeOut: (l) => shown.push(l) })).toBe(0);
    expect(shown).toEqual([adminToken]);
  });

  it("moves an earlier beta's harnesses off the admin token, on install and on update", async () => {
    const { home, env, runCmd, fetchImpl } = setup(false);
    const dataDir = path.join(home, "data");
    const store = openConfigStore(dataDir);
    const adminToken = store.getConfig().adminToken;
    const writeBetaConfig = () => {
      const cfgDir = path.join(home, ".config", "the-librarian");
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, "client.json"),
        JSON.stringify({
          version: 2,
          mode: "local",
          mcpUrl: "http://127.0.0.1:8787/mcp",
          token: adminToken,
          machine: "marvin",
          dataDir,
          bindHost: "127.0.0.1",
          bindPort: 8787,
          wiredHarnesses: ["claude"],
          updatedAt: new Date().toISOString(),
        }),
      );
    };
    const deps = { env, platform: "linux" as const, runCmd, fetchImpl, writeOut: () => {} };

    writeBetaConfig();
    expect(await runCli(["update"], deps)).toBe(0);
    const afterUpdate = readClientConfig(env)!.token;
    expect(openConfigStore(dataDir).verifyToken(afterUpdate)).toMatchObject({ kind: "device" });
    const claude = fs.readFileSync(path.join(home, ".claude.json"), "utf8");
    expect(claude).toContain(afterUpdate);
    expect(claude).not.toContain(adminToken);

    writeBetaConfig();
    expect(await runCli(["install", "--harnesses", "claude"], deps)).toBe(0);
    const afterInstall = readClientConfig(env)!.token;
    expect(afterInstall).not.toBe(adminToken);
    expect(openConfigStore(dataDir).verifyToken(afterInstall)).toMatchObject({ kind: "device" });
  });

  it("--host 127.0.0.1 is 'only this machine': no pairing command for an unreachable address", async () => {
    const { env, runCmd, fetchImpl, pairingRequests, home } = setup(true);
    const lines: string[] = [];
    const code = await runCli(
      [
        "install",
        "--host",
        "127.0.0.1",
        "--harnesses",
        "claude",
        "--data-dir",
        path.join(home, "d"),
      ],
      { env, platform: "linux", runCmd, fetchImpl, writeOut: (l) => lines.push(l) },
    );
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("Only this machine can connect.");
    expect(lines.join("\n")).not.toContain("--remote");
    expect(pairingRequests).toEqual([]);
  });

  it("--access network prints the LAN address for other machines; this machine uses loopback", async () => {
    const { env, runCmd, fetchImpl, home } = setup(false);
    const lines: string[] = [];
    const res = await runInstall({
      mode: "local",
      access: "network",
      dataDir: path.join(home, "d"),
      harnessesRaw: "claude",
      env,
      platform: "linux",
      runCmd,
      fetchImpl,
      sleepMs: async () => {},
      interactive: false,
      writeOut: (l) => lines.push(l),
    });
    expect(res.exitCode).toBe(0);
    const cfg = readClientConfig(env)!;
    expect(cfg.bindHost).toBe("0.0.0.0");
    expect(cfg.mcpUrl).toBe("http://127.0.0.1:8787/mcp");
    const dashboard = lines.find((l) => l.includes("Dashboard:"));
    expect(dashboard).toBeDefined();
    expect(dashboard).not.toContain("127.0.0.1");
    expect(lines.join("\n")).toContain("make a pairing code in the dashboard");
  });

  it("--access local says only this machine can connect and asks the server for no pairing code", async () => {
    const { env, runCmd, fetchImpl, pairingRequests, home } = setup(true);
    const lines: string[] = [];
    const code = await runCli(
      ["install", "--access", "local", "--harnesses", "claude", "--data-dir", path.join(home, "d")],
      { env, platform: "linux", runCmd, fetchImpl, writeOut: (l) => lines.push(l) },
    );
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("MCP server URL:  http://127.0.0.1:8787/mcp");
    expect(lines.join("\n")).toContain("Only this machine can connect.");
    expect(pairingRequests).toEqual([]);
  });

  it("refuses --access tailscale when Tailscale isn't running, and rejects unknown --access values", async () => {
    const { env, runCmd, fetchImpl, home } = setup(false);
    const errors: string[] = [];
    const deps = {
      env,
      platform: "linux" as const,
      runCmd,
      fetchImpl,
      writeOut: () => {},
      writeErr: (l: string) => errors.push(l),
    };
    const dataDir = path.join(home, "d");
    expect(await runCli(["install", "--access", "tailscale", "--data-dir", dataDir], deps)).toBe(1);
    expect(errors.join("\n")).toContain("Tailscale isn't running on this machine");
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(await runCli(["install", "--access", "public"], deps)).toBe(1);
    expect(errors.join("\n")).toContain("Invalid --access: public");
  });

  it("admin-token explains where to run it when there is no server here", async () => {
    const { env } = setup(false);
    const errors: string[] = [];
    expect(await runCli(["admin-token"], { env, writeErr: (l) => errors.push(l) })).toBe(1);
    expect(errors.join("\n")).toContain("No Librarian server on this machine");
  });
});
