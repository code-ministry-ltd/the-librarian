// Main CLI command router for `@the-librarian/cli`.

import { ALL_HARNESSES } from "./client-config.js";
import { runPrivate } from "./commands/private.js";
import { parseAccess } from "./access.js";
import { runAdminToken } from "./commands/admin-token.js";
import { runInstall } from "./commands/install.js";
import { runDoctor, runServerCommand } from "./commands/server.js";
import { runUpdate } from "./commands/update.js";
import { parseHarnessList } from "./harnesses.js";
import { runImport } from "./import/command.js";
import { runImportV1 } from "./import/v1-export.js";
import type { CommandRunner } from "./service.js";
import {
  boolFlag,
  CLI_VERSION,
  cliUsage,
  parseArgs,
  parsePositiveInt,
  stringFlag,
} from "./usage.js";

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
  const err = deps.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  try {
    return await runCliCommand(argv, { ...deps, writeErr: err });
  } catch (e) {
    // A 1.x data folder is a user mistake, not a crash: say what happened, without a stack trace.
    // Matched by name so this Node 22-safe entrypoint never imports server-node up front.
    if (e instanceof Error && e.name === "V1DataDirError") {
      err(e.message);
      return 1;
    }
    throw e;
  }
}

async function runCliCommand(argv: readonly string[], deps: RunCliDeps): Promise<number> {
  const out = deps.writeOut ?? ((s) => process.stdout.write(`${s}\n`));
  const err = deps.writeErr ?? ((s) => process.stderr.write(`${s}\n`));
  const { positionals, flags } = parseArgs(argv);

  if (boolFlag(flags, "version")) {
    out(CLI_VERSION);
    return 0;
  }

  if (flags.docker !== undefined) {
    err(
      "--docker is not supported in The Librarian 2.0: it runs as a native background service. Run the same command without --docker.",
    );
    return 1;
  }

  const command = positionals[0];
  if (!command || boolFlag(flags, "help") || command === "help") {
    out(cliUsage().trimEnd());
    return 0;
  }

  if (command === "private") {
    if (argv.length !== 1) {
      err("Usage: librarian private");
      return 1;
    }
    return runPrivate(deps.env ?? process.env, out, err, deps.fetchImpl);
  }
  if (command === "install") {
    const portStr = stringFlag(flags, "port");
    const port =
      portStr !== undefined ? parsePositiveInt(portStr, { min: 1, max: 65535 }) : undefined;
    if (portStr !== undefined && port === null) {
      err(`Invalid --port: ${portStr}`);
      return 1;
    }
    const accessRaw = stringFlag(flags, "access");
    const access = parseAccess(accessRaw);
    if (accessRaw !== undefined && access === null) {
      err(
        `Invalid --access: ${accessRaw} (expected tailscale, local or network; use --host for any other address)`,
      );
      return 1;
    }
    const mode =
      boolFlag(flags, "cloud") || stringFlag(flags, "cloud-url")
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
      access: access ?? undefined,
      port: port ?? undefined,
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

  if (command === "admin-token") {
    return runAdminToken({
      dataDir: stringFlag(flags, "data-dir"),
      env: deps.env,
      writeOut: out,
      writeErr: err,
    });
  }

  if (command === "update") {
    return runUpdate({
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
    const port =
      portStr !== undefined ? parsePositiveInt(portStr, { min: 1, max: 65535 }) : undefined;
    if (portStr !== undefined && port === null) {
      err(`Invalid --port: ${portStr}`);
      return 1;
    }
    const linesStr = stringFlag(flags, "lines");
    const lines =
      linesStr !== undefined ? parsePositiveInt(linesStr, { min: 1, max: 100_000 }) : undefined;
    if (linesStr !== undefined && lines === null) {
      err(`Invalid --lines: ${linesStr} (expected positive integer)`);
      return 1;
    }
    return runServerCommand({
      subcommand: sub,
      foreground: boolFlag(flags, "foreground"),
      dataDir: stringFlag(flags, "data-dir"),
      host: stringFlag(flags, "host"),
      port: port ?? undefined,
      lines: lines ?? undefined,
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
    const parsed = parseHarnessList(rawHarnesses);
    if (!parsed.ok) {
      err(
        `Unknown harness(es): ${parsed.invalid.join(", ")}. Valid values: ${ALL_HARNESSES.join(", ")}`,
      );
      return 1;
    }
    const res = await runImport({
      harnesses: parsed.harnesses ?? undefined,
      since: stringFlag(flags, "since"),
      includeLegacy: boolFlag(flags, "include-legacy"),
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
