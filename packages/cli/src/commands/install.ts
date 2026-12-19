// `librarian install`: 30-second setup for:
//   1. Local native background service: asks who will connect (Tailscale recommended), gives this
//      machine's harnesses a device token, and prints the URLs, admin token and a pairing command
//   2. Remote self-hosted Librarian pairing (`--remote <url> --pair-code <code>` or `--token <t>`)
//   3. The Librarian Cloud browser device-login (`--cloud` -> the-librarian.codeministry.net)
// Auto-detects and wires all 8 supported agent harnesses cleanly.

import path from "node:path";
import { installLauncher } from "./private.js";
import { fileURLToPath } from "node:url";
import { assertNotV1DataDir, openConfigStore } from "@the-librarian/server-node/config";
import {
  ALL_HARNESSES,
  defaultDataDir,
  deriveServerOrigin,
  normalizeMcpUrl,
  readClientConfig,
  carryOptOuts,
  removeLegacyEnvSnippet,
  resolveMachine,
  writeClientConfig,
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
import {
  accessFor,
  accessForHost,
  lanIPv4,
  askAccess,
  terminalAsk,
  urlHost,
  type AccessChoice,
  type AccessKind,
  type AskFn,
} from "../access.js";
import { checkNodeVersion } from "../node-version.js";
import {
  defaultCommandRunner,
  detectTailscale,
  installNativeService,
  type CommandRunner,
} from "../service.js";
import {
  CLI_PACKAGE,
  DEFAULT_CLOUD_URL,
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
} from "../usage.js";

const MAX_DEVICE_LOGIN_TTL_SEC = 600;

export interface InstallOptions {
  readonly mode?: InstallMode | undefined;
  readonly remoteUrl?: string | undefined;
  readonly pairCode?: string | undefined;
  readonly token?: string | undefined;
  readonly cloudUrl?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly host?: string | undefined;
  /** Who can reach a local server (`--access`); asked interactively when neither this nor host is set. */
  readonly access?: Exclude<AccessKind, "custom"> | undefined;
  readonly port?: number | undefined;
  readonly machine?: string | undefined;
  readonly harnessesRaw?: string | undefined;
  readonly switchCodex?: boolean | undefined;
  readonly noService?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly runCmd?: CommandRunner | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
  /** Whether a person is at a terminal (prompts, admin token shown). Default: stdin and stdout are TTYs. */
  readonly interactive?: boolean | undefined;
  readonly ask?: AskFn | undefined;
}

export interface InstallResult {
  readonly exitCode: number;
  readonly config: ClientConfig | null;
  readonly wired: readonly HarnessWireOutcome[];
  readonly pairingCode?: string | undefined;
}

function assertSameOriginUrl(rawUrl: string, expectedOrigin: string, label: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.origin !== expectedOrigin) return null;
    return parsed.toString();
  } catch {
    return label ? null : null;
  }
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
      signal: AbortSignal.timeout(15_000),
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

interface LivePairingCode {
  readonly code: string;
  readonly expiresAt: string | null;
}

/** Ask the running server for a pairing code, retrying briefly while the service starts. */
async function requestLivePairingCode(
  localOrigin: string,
  adminToken: string,
  fetchImpl: typeof fetch,
  sleepMs: (ms: number) => Promise<void>,
  attempts = 10,
): Promise<LivePairingCode | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(`${localOrigin}/api/pairing/code`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminToken}` },
        redirect: "error",
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (typeof body.code === "string" && body.code) {
          return {
            code: body.code,
            expiresAt: typeof body.expires_at === "string" ? body.expires_at : null,
          };
        }
      }
      if (res.status === 401 || res.status === 403) return null;
    } catch {
      // Not listening yet: the service is still starting.
    }
    if (i < attempts - 1) await sleepMs(500);
  }
  return null;
}

function minutesUntil(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 60_000)) : null;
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
      signal: AbortSignal.timeout(15_000),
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
  const rawVerifyUrl =
    typeof startBody.verification_uri_complete === "string"
      ? startBody.verification_uri_complete
      : typeof startBody.verification_uri === "string"
        ? startBody.verification_uri
        : `${opts.cloudOrigin}/device`;
  const verifyUrl = assertSameOriginUrl(rawVerifyUrl, opts.cloudOrigin, "verification_uri");
  if (!verifyUrl) {
    return {
      ok: false,
      message: `Cloud server returned an untrusted verification URL (must match ${opts.cloudOrigin}).`,
    };
  }

  const intervalSec =
    typeof startBody.interval === "number" && startBody.interval >= 1
      ? Math.min(30, startBody.interval)
      : 2;
  const expiresInSec =
    typeof startBody.expires_in === "number" && startBody.expires_in > 0
      ? Math.min(MAX_DEVICE_LOGIN_TTL_SEC, startBody.expires_in)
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
        signal: AbortSignal.timeout(15_000),
      })
      .catch(() => null);
    if (!pollRes) continue;
    const pollBody = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;

    if (pollRes.ok && pollBody.status === "approved" && typeof pollBody.token === "string") {
      const rawMcpUrl =
        typeof pollBody.mcp_url === "string" && pollBody.mcp_url
          ? pollBody.mcp_url
          : `${opts.cloudOrigin}/mcp`;
      const normalized = normalizeMcpUrl(rawMcpUrl);
      const validated = normalized
        ? assertSameOriginUrl(normalized, opts.cloudOrigin, "mcp_url")
        : null;
      if (!validated) {
        return {
          ok: false,
          message: `Cloud server returned an untrusted mcp_url (must match ${opts.cloudOrigin}).`,
        };
      }
      return { ok: true, mcpUrl: validated, token: pollBody.token };
    }
    if (pollBody.status === "denied" || pollBody.status === "expired") {
      return { ok: false, message: `Device authorization ${pollBody.status}.` };
    }
    if (pollRes.status >= 400 && pollBody.status !== "pending" && pollBody.status !== "slow_down") {
      return { ok: false, message: `Device authorization failed (HTTP ${pollRes.status}).` };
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

  const parsedHarnesses = parseHarnessList(opts.harnessesRaw);
  if (!parsedHarnesses.ok) {
    err(
      `Unknown harness(es): ${parsedHarnesses.invalid.join(", ")}. Valid values: ${ALL_HARNESSES.join(", ")}`,
    );
    return { exitCode: 1, config: null, wired: [] };
  }

  const mode: InstallMode = opts.mode
    ? opts.mode
    : opts.remoteUrl
      ? "remote"
      : opts.cloudUrl
        ? "cloud"
        : "local";
  const previous = readClientConfig(env);
  const machine = resolveMachine(opts.machine ?? previous?.machine);

  const port = opts.port ?? DEFAULT_LOCAL_PORT;
  // A reinstall keeps the data folder an earlier local install chose.
  const dataDir = path.resolve(
    opts.dataDir ??
      (previous?.mode === "local" ? previous.dataDir : undefined) ??
      defaultDataDir(env),
  );
  const dry = Boolean(opts.dryRun);
  // Also on --dry-run, so a rehearsal shows the problem before the real run.
  if (mode === "local") assertNotV1DataDir(dataDir);

  let mcpUrl: string;
  let token = opts.token?.trim() ?? "";
  let pairingCode: string | undefined;
  const interactive = opts.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let harnessesToWire: HarnessId[] =
    parsedHarnesses.harnesses !== null ? parsedHarnesses.harnesses : detectInstalledHarnesses(env);

  if (interactive && !dry && parsedHarnesses.harnesses === null && harnessesToWire.length) {
    out("Detected agents: " + harnessesToWire.join(", "));
    const answer = (
      await (opts.ask ?? terminalAsk())(
        "Configure which agents? Enter names separated by commas, none, or press Enter for all detected agents: ",
      )
    ).trim();
    if (answer.toLowerCase() === "none") harnessesToWire = [];
    else if (answer) {
      const selection = parseHarnessList(answer);
      if (!selection.ok || !selection.harnesses) {
        err("Invalid agent selection. No settings changed.");
        return { exitCode: 1, config: null, wired: [] };
      }
      harnessesToWire = selection.harnesses;
    }
  }
  let host = DEFAULT_LOCAL_HOST;
  let access: AccessChoice | null = null;
  let adminToken: string | null = null;
  let pairing: LivePairingCode | null = null;

  if (mode === "local") {
    const nodeCheck = checkNodeVersion();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return { exitCode: 1, config: null, wired: [] };
    }
    const ts = detectTailscale(runCmd);
    const savedHost = previous?.mode === "local" ? previous.bindHost : undefined;
    try {
      if (opts.host !== undefined) access = accessForHost(opts.host, ts);
      else if (opts.access) access = accessFor(opts.access, ts);
      else if (interactive) {
        access = await askAccess(opts.ask ?? terminalAsk(), out, ts, lanIPv4, savedHost);
      } else if (savedHost) access = accessForHost(savedHost, ts);
      else access = accessFor("local", ts);
    } catch (e) {
      err((e as Error).message);
      return { exitCode: 1, config: null, wired: [] };
    }
    if (!access) {
      err("Install cancelled; nothing was changed.");
      return { exitCode: 1, config: null, wired: [] };
    }
    host = access.bindHost;
    const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
    const localOrigin = `http://${urlHost(connectHost)}:${port}`;
    mcpUrl = `${localOrigin}/mcp`;
    if (!dry) {
      const store = openConfigStore(dataDir, {
        ...(token ? { initialAdminToken: token } : {}),
      });
      adminToken = store.getConfig().adminToken;
      // This machine's harnesses get a device token, like any other machine: a leaked client.json
      // can capture and search, but never administer the server. Reinstalls keep the same one.
      const saved = previous?.mode === "local" ? previous.token : "";
      const verdict = saved ? store.verifyToken(saved) : { valid: false as const };
      const keepToken = verdict.valid && verdict.kind === "device";
      token = keepToken ? saved : store.createDevice(`${machine} (server)`).token;
      if (opts.noService && !keepToken) {
        out(
          "If the server is already running, restart it so it accepts this machine's new device token.",
        );
      }
      if (!opts.noService) {
        const cliBinPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin.js");
        const svc = installNativeService(
          { nodePath: process.execPath, cliBinPath, dataDir, host, port },
          { platform: opts.platform, env, run: runCmd, dryRun: false },
        );
        out(svc.note);
        // A pairing code is a credential for 10 minutes: only fetch one to show a person.
        if (access.kind !== "local" && svc.started && interactive) {
          pairing = await requestLivePairingCode(localOrigin, adminToken, fetchImpl, sleepMs);
          pairingCode = pairing?.code;
        }
      }
    } else {
      token ||= "dry-run-local-token";
      out(`[dry-run] Would initialize local server at ${mcpUrl} (data: ${dataDir}).`);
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

  const wired: HarnessWireOutcome[] = [];
  for (const h of harnessesToWire) {
    const outcome = wireHarness(
      h,
      { mcpUrl, token, machine },
      { env, dryRun: dry, switchCodex: opts.switchCodex },
    );
    wired.push(outcome);
    out(`  [${outcome.harness}] ${outcome.note}`);
  }

  const carried = carryOptOuts(previous, env);
  const config: ClientConfig = {
    version: 2,
    mode,
    mcpUrl,
    token,
    machine,
    ...(mode === "local" ? { dataDir, bindHost: host, bindPort: port } : {}),
    // Keep the machine's privacy opt-outs (from client.json, or once from the shell).
    ...carried.optOuts,
    wiredHarnesses: wired.filter((w) => w.wired).map((w) => w.harness),
    updatedAt: new Date().toISOString(),
  };

  if (!dry) {
    const cfgFile = writeClientConfig(config, env);
    removeLegacyEnvSnippet(env);
    installLauncher(env, out);
    out("");
    out(`Saved settings (0600): ${cfgFile}`);
    for (const line of carried.fromShell) out(`Kept your shell's opt-out in that file: ${line}`);
    out("Every 2.x harness plugin reads this file; there is nothing to add to your shell profile.");
    printSummary({
      out,
      mode,
      mcpUrl,
      port,
      access,
      adminToken,
      interactive,
      pairing,
      noService: Boolean(opts.noService),
    });
    out("");
    out("Tip: run `librarian import` to backfill historical transcripts and token analytics.");
  }

  return {
    exitCode: 0,
    config,
    wired,
    ...(pairingCode ? { pairingCode } : {}),
  };
}

/** The addresses, admin token and next steps, said plainly at the end of an install. */
function printSummary(o: {
  out: (line: string) => void;
  mode: InstallMode;
  mcpUrl: string;
  port: number;
  access: AccessChoice | null;
  adminToken: string | null;
  interactive: boolean;
  pairing: LivePairingCode | null;
  noService: boolean;
}): void {
  const { out } = o;
  const origin =
    o.mode === "local" && o.access
      ? `http://${urlHost(o.access.publicHost)}:${o.port}`
      : (deriveServerOrigin(o.mcpUrl) ?? o.mcpUrl);
  out("");
  out(o.mode === "local" ? "Your Librarian server:" : "Connected to:");
  out(`  Dashboard:       ${origin}`);
  out(`  MCP server URL:  ${origin}/mcp`);

  if (o.mode === "cloud") return;
  if (o.mode === "remote") {
    out("");
    out(
      `Sign in to the dashboard with the server's admin token (run \`npx ${CLI_PACKAGE} admin-token\` on the server to see it).`,
    );
    return;
  }

  out("");
  if (o.adminToken && o.interactive) {
    out(`  Admin token:     ${o.adminToken}`);
    out("  Save it in your password manager: you sign in to the dashboard with it.");
  } else if (o.adminToken) {
    out("  Admin token:     not shown, because this isn't an interactive terminal.");
  }
  if (o.adminToken) {
    out(`  See it again on this machine with: npx ${CLI_PACKAGE} admin-token`);
  }

  out("");
  if (o.access?.kind === "local") {
    out("Only this machine can connect. To use it from other machines, run install again.");
    return;
  }
  const remoteCmd = `npx ${CLI_PACKAGE} install --remote ${origin}`;
  if (o.pairing) {
    const mins = minutesUntil(o.pairing.expiresAt);
    out(`Connect another machine (this code works once${mins ? `, for ${mins} minutes` : ""}):`);
    out(`  ${remoteCmd} --pair-code ${o.pairing.code}`);
    out("Make more codes in the dashboard: Settings & Connect.");
  } else {
    out(
      o.noService
        ? "Connect another machine: start the server, make a pairing code in the dashboard (Settings & Connect), then run:"
        : "Connect another machine: make a pairing code in the dashboard (Settings & Connect), then run:",
    );
    out(`  ${remoteCmd} --pair-code <CODE>`);
  }
}
