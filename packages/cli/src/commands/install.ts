// `librarian install`: 30-second setup for:
//   1. Local native Node 24 background service (zero Docker, auto-wired local auth) + Tailscale pairing hint
//   2. Remote self-hosted Librarian pairing (`--remote <url> --pair-code <code>` or `--token <t>`)
//   3. The Librarian Cloud browser device-login (`--cloud` -> the-librarian.codeministry.net)
//   4. Optional Docker Compose (`--docker`)
// Auto-detects and wires all 8 supported agent harnesses cleanly.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultDataDir,
  deriveServerOrigin,
  normalizeMcpUrl,
  resolveMachine,
  writeClientConfig,
  writeEnvShellSnippet,
  type ClientConfig,
  type HarnessId,
  type InstallMode,
} from "../client-config.js";
import {
  detectInstalledHarnesses,
  parseHarnessList,
  wireHarness,
  type HarnessWireOutcome,
} from "../harnesses.js";
import { checkNode24 } from "../node-version.js";
import {
  defaultCommandRunner,
  detectTailscale,
  installNativeService,
  renderDockerCompose,
  type CommandRunner,
} from "../service.js";
import { DEFAULT_CLOUD_URL, DEFAULT_LOCAL_HOST, DEFAULT_LOCAL_PORT } from "../usage.js";

export interface InstallOptions {
  readonly mode?: InstallMode | undefined;
  readonly remoteUrl?: string | undefined;
  readonly pairCode?: string | undefined;
  readonly token?: string | undefined;
  readonly cloudUrl?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly host?: string | undefined;
  readonly port?: number | undefined;
  readonly machine?: string | undefined;
  readonly harnessesRaw?: string | undefined;
  readonly noService?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly runCmd?: CommandRunner | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export interface InstallResult {
  readonly exitCode: number;
  readonly config: ClientConfig | null;
  readonly wired: readonly HarnessWireOutcome[];
  readonly pairingCode?: string | undefined;
}

async function exchangePairingCode(
  origin: string,
  code: string,
  label: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; token: string } | { ok: false; message: string }> {
  try {
    const res = await fetchImpl(`${origin}/api/pairing/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, label }),
      redirect: "error",
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body.token !== "string" || !body.token) {
      return {
        ok: false,
        message:
          typeof body.message === "string"
            ? body.message
            : `Pairing failed with HTTP ${res.status}.`,
      };
    }
    return { ok: true, token: body.token };
  } catch (err) {
    return {
      ok: false,
      message: `Could not reach ${origin}/api/pairing/exchange (${err instanceof Error ? err.message : "network error"}).`,
    };
  }
}

async function runCloudDeviceLogin(opts: {
  readonly cloudOrigin: string;
  readonly machine: string;
  readonly fetchImpl: typeof fetch;
  readonly sleepMs: (ms: number) => Promise<void>;
  readonly out: (line: string) => void;
}): Promise<{ ok: true; mcpUrl: string; token: string } | { ok: false; message: string }> {
  const startRes = await opts
    .fetchImpl(`${opts.cloudOrigin}/api/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: opts.machine }),
      redirect: "error",
    })
    .catch(() => null);

  if (!startRes || !startRes.ok) {
    return {
      ok: false,
      message: `Cloud device-login start failed (HTTP ${startRes?.status ?? 0}).`,
    };
  }

  const startBody = (await startRes.json().catch(() => ({}))) as Record<string, unknown>;
  const deviceCode = typeof startBody.device_code === "string" ? startBody.device_code : "";
  const userCode = typeof startBody.user_code === "string" ? startBody.user_code : "";
  const verifyUrl =
    typeof startBody.verification_uri_complete === "string"
      ? startBody.verification_uri_complete
      : typeof startBody.verification_uri === "string"
        ? startBody.verification_uri
        : `${opts.cloudOrigin}/device`;
  const intervalSec =
    typeof startBody.interval === "number" && startBody.interval >= 1 ? startBody.interval : 2;
  const expiresInSec =
    typeof startBody.expires_in === "number" && startBody.expires_in > 0
      ? startBody.expires_in
      : 300;

  if (!deviceCode || !userCode) {
    return { ok: false, message: "Cloud server returned an incomplete device-login challenge." };
  }

  opts.out(`Open in your browser to authorize this machine: ${verifyUrl}`);
  opts.out(`Confirmation code: ${userCode}`);

  const deadline = Date.now() + expiresInSec * 1000;
  while (Date.now() < deadline) {
    await opts.sleepMs(intervalSec * 1000);
    const pollRes = await opts
      .fetchImpl(`${opts.cloudOrigin}/api/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_code: deviceCode }),
        redirect: "error",
      })
      .catch(() => null);
    if (!pollRes) continue;
    const pollBody = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (pollRes.ok && pollBody.status === "approved" && typeof pollBody.token === "string") {
      const mcpUrl =
        typeof pollBody.mcp_url === "string" && pollBody.mcp_url
          ? pollBody.mcp_url
          : `${opts.cloudOrigin}/mcp`;
      return { ok: true, mcpUrl, token: pollBody.token };
    }
    if (pollBody.status === "denied" || pollBody.status === "expired") {
      return { ok: false, message: `Device authorization ${pollBody.status}.` };
    }
  }
  return { ok: false, message: "Device authorization timed out." };
}

export async function runInstall(opts: InstallOptions = {}): Promise<InstallResult> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const fetchImpl = opts.fetchImpl ?? fetch;
  const runCmd = opts.runCmd ?? defaultCommandRunner;
  const sleepMs =
    opts.sleepMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const mode: InstallMode = opts.mode
    ? opts.mode
    : opts.remoteUrl
      ? "remote"
      : opts.cloudUrl
        ? "cloud"
        : "local";
  const machine = resolveMachine(opts.machine, env);
  const host = opts.host ?? DEFAULT_LOCAL_HOST;
  const port = opts.port ?? DEFAULT_LOCAL_PORT;
  const dataDir = path.resolve(opts.dataDir ?? defaultDataDir(env));
  const dry = Boolean(opts.dryRun);

  let mcpUrl: string;
  let token = opts.token?.trim() ?? "";
  let pairingCode: string | undefined;

  if (mode === "local") {
    const nodeCheck = checkNode24();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return { exitCode: 1, config: null, wired: [] };
    }
    mcpUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/mcp`;
    if (!dry) {
      const serverMod = await import("@the-librarian/server-node");
      const store = serverMod.openConfigStore(dataDir, {
        ...(token ? { initialAdminToken: token } : {}),
      });
      token = store.getConfig().adminToken;
      if (!opts.noService) {
        const cliBinPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin.js");
        const svc = installNativeService(
          { nodePath: process.execPath, cliBinPath, dataDir, host, port },
          { platform: opts.platform, env, run: runCmd, dryRun: false },
        );
        out(svc.note);
      }
      const ts = detectTailscale(runCmd);
      if (ts.available) {
        const pair = store.createPairingCode();
        pairingCode = pair.code;
        const tsHost = ts.dnsName ?? ts.ipv4;
        out("");
        out(`Tailscale detected (${tsHost}). Pair another machine with:`);
        out(
          `  npx @the-librarian/cli install --remote http://${tsHost}:${port} --pair-code ${pair.code}`,
        );
      }
    } else {
      token ||= "dry-run-local-token";
      out(`[dry-run] Would initialize local Node 24 server at ${mcpUrl} (data: ${dataDir}).`);
    }
  } else if (mode === "docker") {
    mcpUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/mcp`;
    const composePath = path.join(dataDir, "docker-compose.yml");
    if (!dry) {
      const serverMod = await import("@the-librarian/server-node");
      const store = serverMod.openConfigStore(dataDir, {
        ...(token ? { initialAdminToken: token } : {}),
      });
      token = store.getConfig().adminToken;
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(composePath, renderDockerCompose({ dataDir, host, port }), "utf8");
      const up = runCmd("docker", ["compose", "-f", composePath, "up", "-d"]);
      out(
        up.ok
          ? `Docker service started via ${composePath}.`
          : `Wrote ${composePath}; start manually with: docker compose -f ${composePath} up -d`,
      );
    } else {
      token ||= "dry-run-docker-token";
      out(`[dry-run] Would write ${composePath} and run docker compose up -d.`);
    }
  } else if (mode === "remote") {
    const normalized = normalizeMcpUrl(opts.remoteUrl ?? "");
    const origin = normalized ? deriveServerOrigin(normalized) : null;
    if (!normalized || !origin) {
      err(`Invalid --remote URL: ${opts.remoteUrl ?? "(empty)"}`);
      return { exitCode: 1, config: null, wired: [] };
    }
    mcpUrl = normalized;
    if (!token && opts.pairCode) {
      if (dry) {
        token = "dry-run-paired-token";
        out(`[dry-run] Would exchange pairing code at ${origin}/api/pairing/exchange.`);
      } else {
        const res = await exchangePairingCode(origin, opts.pairCode, machine, fetchImpl);
        if (!res.ok) {
          err(res.message);
          return { exitCode: 1, config: null, wired: [] };
        }
        token = res.token;
        out(`Paired machine "${machine}" with ${origin}.`);
      }
    }
    if (!token) {
      err("Remote install requires either `--pair-code <code>` or `--token <bearer-token>`.");
      return { exitCode: 1, config: null, wired: [] };
    }
  } else {
    // Cloud device-login mode.
    const cloudOrigin = deriveServerOrigin(opts.cloudUrl ?? DEFAULT_CLOUD_URL);
    if (!cloudOrigin) {
      err(`Invalid --cloud-url: ${opts.cloudUrl}`);
      return { exitCode: 1, config: null, wired: [] };
    }
    if (dry) {
      mcpUrl = `${cloudOrigin}/mcp`;
      token = "dry-run-cloud-token";
      out(`[dry-run] Would initiate Cloud device-login at ${cloudOrigin}/api/device/start.`);
    } else if (token) {
      mcpUrl = `${cloudOrigin}/mcp`;
    } else {
      const login = await runCloudDeviceLogin({
        cloudOrigin,
        machine,
        fetchImpl,
        sleepMs,
        out,
      });
      if (!login.ok) {
        err(login.message);
        return { exitCode: 1, config: null, wired: [] };
      }
      mcpUrl = login.mcpUrl;
      token = login.token;
      out(`Connected to The Librarian Cloud (${cloudOrigin}).`);
    }
  }

  const explicitHarnesses = parseHarnessList(opts.harnessesRaw);
  const harnessesToWire: HarnessId[] =
    explicitHarnesses !== null ? explicitHarnesses : detectInstalledHarnesses(env);

  const wired: HarnessWireOutcome[] = [];
  for (const h of harnessesToWire) {
    const outcome = wireHarness(h, { mcpUrl, token, machine }, { env, dryRun: dry });
    wired.push(outcome);
    out(`  [${outcome.harness}] ${outcome.note}`);
  }

  const config: ClientConfig = {
    version: 2,
    mode,
    mcpUrl,
    token,
    machine,
    ...(mode === "local" || mode === "docker" ? { dataDir } : {}),
    wiredHarnesses: wired.filter((w) => w.wired).map((w) => w.harness),
    updatedAt: new Date().toISOString(),
  };

  if (!dry) {
    const cfgFile = writeClientConfig(config, env);
    const envFile = writeEnvShellSnippet(config, env);
    out("");
    out(`Saved client config (0600): ${cfgFile}`);
    out(`Saved shell env snippet (0600): ${envFile}`);
    out(`Dashboard: ${deriveServerOrigin(mcpUrl) ?? mcpUrl}`);
    out("Tip: run `librarian import` to backfill historical transcripts and token analytics.");
  }

  return {
    exitCode: 0,
    config,
    wired,
    ...(pairingCode ? { pairingCode } : {}),
  };
}
