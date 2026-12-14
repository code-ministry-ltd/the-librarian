// Main CLI command router for `@the-librarian/cli`.

import { runInstall } from "./commands/install.js";
import { runDoctor, runServerCommand } from "./commands/server.js";
import { runUpdate } from "./commands/update.js";
import { parseHarnessList } from "./harnesses.js";
import { runImport } from "./import/command.js";
import { runImportV1 } from "./import/v1-export.js";
import type { CommandRunner } from "./service.js";
import { boolFlag, CLI_VERSION, cliUsage, parseArgs, stringFlag } from "./usage.js";

export interface RunCliDeps {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly runCmd?: CommandRunner | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
  readonly writeOut?: (line: string) => void;
  readonly writeErr?: (line: string) => void;
}

export async function runCli(argv: readonly string[], deps: RunCliDeps = {}): Promise<number> {
  const out = deps.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = deps.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const { positionals, flags } = parseArgs(argv);

  if (boolFlag(flags, "version")) {
    out(CLI_VERSION);
    return 0;
  }

  const command = positionals[0];
  if (!command || boolFlag(flags, "help") || command === "help") {
    out(cliUsage().trimEnd());
    return 0;
  }

  if (command === "install") {
    const portStr = stringFlag(flags, "port");
    const port = portStr ? Number.parseInt(portStr, 10) : undefined;
    if (portStr && (!Number.isFinite(port) || (port ?? 0) <= 0 || (port ?? 0) > 65535)) {
      err(`Invalid --port: ${portStr}`);
      return 1;
    }
    const mode = boolFlag(flags, "docker")
      ? "docker"
      : boolFlag(flags, "cloud") || stringFlag(flags, "cloud-url")
        ? "cloud"
        : stringFlag(flags, "remote")
          ? "remote"
          : "local";
    const res = await runInstall({
      mode,
      remoteUrl: stringFlag(flags, "remote"),
      pairCode: stringFlag(flags, "pair-code"),
      token: stringFlag(flags, "token"),
      cloudUrl: stringFlag(flags, "cloud-url"),
      dataDir: stringFlag(flags, "data-dir"),
      host: stringFlag(flags, "host"),
      port,
      machine: stringFlag(flags, "machine"),
      harnessesRaw: stringFlag(flags, "harnesses"),
      noService: boolFlag(flags, "no-service"),
      dryRun: boolFlag(flags, "dry-run"),
      env: deps.env,
      platform: deps.platform,
      fetchImpl: deps.fetchImpl,
      runCmd: deps.runCmd,
      sleepMs: deps.sleepMs,
      writeOut: out,
      writeErr: err,
    });
    return res.exitCode;
  }

  if (command === "update") {
    return runUpdate({
      docker: boolFlag(flags, "docker"),
      dryRun: boolFlag(flags, "dry-run"),
      env: deps.env,
      platform: deps.platform,
      runCmd: deps.runCmd,
      writeOut: out,
      writeErr: err,
    });
  }

  if (command === "server") {
    const sub = positionals[1] ?? "status";
    const portStr = stringFlag(flags, "port");
    const linesStr = stringFlag(flags, "lines");
    return runServerCommand({
      subcommand: sub,
      foreground: boolFlag(flags, "foreground"),
      docker: boolFlag(flags, "docker"),
      dataDir: stringFlag(flags, "data-dir"),
      host: stringFlag(flags, "host"),
      port: portStr ? Number.parseInt(portStr, 10) : undefined,
      lines: linesStr ? Number.parseInt(linesStr, 10) : undefined,
      env: deps.env,
      platform: deps.platform,
      fetchImpl: deps.fetchImpl,
      runCmd: deps.runCmd,
      writeOut: out,
      writeErr: err,
    });
  }

  if (command === "status" || command === "doctor") {
    const res = await runDoctor({
      dataDir: stringFlag(flags, "data-dir"),
      env: deps.env,
      fetchImpl: deps.fetchImpl,
      writeOut: out,
    });
    return res.exitCode;
  }

  if (command === "import") {
    const rawHarnesses = stringFlag(flags, "harness") ?? stringFlag(flags, "harnesses");
    const harnesses = parseHarnessList(rawHarnesses) ?? undefined;
    const res = await runImport({
      harnesses,
      since: stringFlag(flags, "since"),
      dryRun: boolFlag(flags, "dry-run"),
      direct: boolFlag(flags, "direct"),
      dataDir: stringFlag(flags, "data-dir"),
      machine: stringFlag(flags, "machine"),
      env: deps.env,
      fetchImpl: deps.fetchImpl,
      writeOut: out,
      writeErr: err,
    });
    return res.exitCode;
  }

  if (command === "import-v1") {
    const oldDir = positionals[1];
    if (!oldDir) {
      err("Usage: librarian import-v1 <old-data-dir> [--out <file.md>] [--include-archived]");
      return 1;
    }
    const res = await runImportV1(oldDir, {
      outPath: stringFlag(flags, "out"),
      includeArchived: boolFlag(flags, "include-archived"),
      cwd: deps.cwd,
      writeOut: out,
      writeErr: err,
    });
    return res.exitCode;
  }

  err(`Unknown command: ${command}\n\n${cliUsage()}`);
  return 1;
}
