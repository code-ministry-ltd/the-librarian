// `librarian update`: refreshes local Node 24 daemon (or Docker image) and
// re-wires every configured harness in one command.

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  defaultDataDir,
  readClientConfig,
  writeClientConfig,
  writeEnvShellSnippet,
} from "../client-config.js";
import { wireHarness } from "../harnesses.js";
import { defaultCommandRunner, installNativeService, type CommandRunner } from "../service.js";
import { DEFAULT_LOCAL_HOST, DEFAULT_LOCAL_PORT } from "../usage.js";

interface UpdateOptions {
  readonly docker?: boolean | undefined;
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

  const useDocker = Boolean(opts.docker || cfg.mode === "docker");
  if (useDocker) {
    const dataDir = cfg.dataDir ?? defaultDataDir(env);
    const composePath = path.join(dataDir, "docker-compose.yml");
    if (dry) {
      out(`[dry-run] Would pull and restart Docker compose at ${composePath}.`);
    } else {
      const pull = runCmd("docker", ["compose", "-f", composePath, "pull"]);
      const up = pull.ok ? runCmd("docker", ["compose", "-f", composePath, "up", "-d"]) : pull;
      out(up.ok ? "Updated Docker container." : `Docker update failed: ${up.stderr.trim()}`);
    }
  } else if (cfg.mode === "local") {
    const dataDir = cfg.dataDir ?? defaultDataDir(env);
    const parsedUrl = new URL(cfg.mcpUrl);
    const host = parsedUrl.hostname || DEFAULT_LOCAL_HOST;
    const port = parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : DEFAULT_LOCAL_PORT;
    const cliBinPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../bin.js");
    const svc = installNativeService(
      { nodePath: process.execPath, cliBinPath, dataDir, host, port },
      { platform: opts.platform, env, run: runCmd, dryRun: dry },
    );
    out(svc.note);
  }

  for (const h of cfg.wiredHarnesses) {
    const res = wireHarness(
      h,
      { mcpUrl: cfg.mcpUrl, token: cfg.token, machine: cfg.machine },
      { env, dryRun: dry },
    );
    out(`  [${res.harness}] ${res.note}`);
  }

  if (!dry) {
    const next = { ...cfg, updatedAt: new Date().toISOString() };
    writeClientConfig(next, env);
    writeEnvShellSnippet(next, env);
    out("Update complete.");
  }

  return 0;
}
