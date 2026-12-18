// `librarian update`: refreshes the local Node background service and
// re-wires every configured harness in one command.

import path from "node:path";
import { installLauncher } from "./private.js";
import { fileURLToPath } from "node:url";
import { assertNotV1DataDir, openConfigStore } from "@the-librarian/server-node/config";
import {
  defaultDataDir,
  readClientConfig,
  carryOptOuts,
  removeLegacyEnvSnippet,
  writeClientConfig,
} from "../client-config.js";
import { wireHarness } from "../harnesses.js";
import { checkNodeVersion } from "../node-version.js";
import { defaultCommandRunner, installNativeService, type CommandRunner } from "../service.js";
import { DEFAULT_LOCAL_HOST, DEFAULT_LOCAL_PORT } from "../usage.js";

interface UpdateOptions {
  readonly dryRun?: boolean | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly runCmd?: CommandRunner | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export async function runUpdate(opts: UpdateOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = opts.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const runCmd = opts.runCmd ?? defaultCommandRunner;
  const dry = Boolean(opts.dryRun);

  const cfg = readClientConfig(env);
  if (!cfg) {
    err("No existing Librarian client config found. Run `librarian install` first.");
    return 1;
  }

  let serviceFailed = false;
  let token = cfg.token;
  if (cfg.mode === "local") {
    const nodeCheck = checkNodeVersion();
    if (!nodeCheck.ok) {
      err(nodeCheck.message);
      return 1;
    }
    const dataDir = cfg.dataDir ?? defaultDataDir(env);
    assertNotV1DataDir(dataDir);
    // Earlier 2.0 betas gave this machine's harnesses the admin token. Swap it for a device
    // token (before the restart below, so the server loads it).
    if (!dry) {
      const store = openConfigStore(dataDir);
      const verdict = store.verifyToken(cfg.token);
      if (verdict.valid && verdict.kind === "admin") {
        token = store.createDevice(`${cfg.machine} (server)`).token;
        out("This machine's agents now use their own device token instead of the admin token.");
      }
    }
    let fallbackHost = DEFAULT_LOCAL_HOST;
    let fallbackPort = DEFAULT_LOCAL_PORT;
    try {
      const parsedUrl = new URL(cfg.mcpUrl);
      if (parsedUrl.hostname) fallbackHost = parsedUrl.hostname;
      if (parsedUrl.port) {
        const p = Number.parseInt(parsedUrl.port, 10);
        if (Number.isInteger(p) && p > 0 && p <= 65535) fallbackPort = p;
      }
    } catch {
      err(`Malformed mcpUrl in client config: ${cfg.mcpUrl}`);
      return 1;
    }
    const host = cfg.bindHost ?? fallbackHost;
    const port = cfg.bindPort ?? fallbackPort;
    const cliBinPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin.js");
    const svc = installNativeService(
      { nodePath: process.execPath, cliBinPath, dataDir, host, port },
      { platform: opts.platform, env, run: runCmd, dryRun: dry },
    );
    out(svc.note);
    if (!dry && !svc.started) {
      serviceFailed = true;
    }
  }

  let harnessFailed = false;
  if (!opts.dryRun) installLauncher(env, out);
  for (const h of cfg.wiredHarnesses) {
    const res = wireHarness(
      h,
      { mcpUrl: cfg.mcpUrl, token, machine: cfg.machine },
      { env, dryRun: dry },
    );
    out(`  [${res.harness}] ${res.note}`);
    if (!res.wired) harnessFailed = true;
  }

  if (!dry) {
    const carried = carryOptOuts(cfg, env);
    const next = {
      ...cfg,
      liveCaptureSince: cfg.liveCaptureSince ?? Date.now(),
      token,
      ...carried.optOuts,
      updatedAt: new Date().toISOString(),
    };
    writeClientConfig(next, env);
    for (const line of carried.fromShell) out(`Kept your shell's opt-out in client.json: ${line}`);
    removeLegacyEnvSnippet(env);
  }

  if (serviceFailed || harnessFailed) {
    return 1;
  }
  if (!dry) out("Update complete.");
  return 0;
}
