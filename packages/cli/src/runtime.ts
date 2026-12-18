// CLI runtime — pure function over a `LibrarianStore`.
//
// `runCli(argv, store)` resolves to `{ stdout, exitCode }` so the bin
// entry can shape it into a real process exit and tests can assert
// against the captured output without spawning a subprocess.
//
// ASYNC since spec 073 T1: `refs add <url>` fetches over the network, so the
// dispatcher must be able to await. Individual commands may still be
// synchronous — a `Command` returning a plain `CliResult` is awaited here
// unchanged, so nothing that predates this had to move.
//
// sessions-rethink PR 7 — the `sessions <verb>` dispatcher and its
// usage block are retired with the rest of the session subsystem.
// Per-verb logic for the surviving surfaces (handoffs, auth) lives
// under `commands/` and is dispatched here.

import { SYSTEM_ACTOR_IDS, type LibrarianStore } from "@librarian/core";
import type { CliResult, Command } from "./commands/_shared.js";
import { authUsage, authVerbs } from "./commands/auth.js";
import { backupCommand } from "./commands/backup.js";
import { exportCommand } from "./commands/export.js";
import { handoffVerbs, refsVerbs } from "./commands/index.js";
import { migrateDataDirCommand } from "./commands/migrate-data-dir.js";
import { refsUsage } from "./commands/refs-add.js";
import { restoreCommand } from "./commands/restore.js";
import { parseFlags } from "./parse-flags.js";

export type { CliResult } from "./commands/_shared.js";

// Top-level commands that take flags (unlike the bare rebuild/seed).
const topLevelCommands: Record<string, Command> = {
  backup: backupCommand,
  restore: restoreCommand,
  export: exportCommand,
  "migrate-data-dir": migrateDataDirCommand,
};

export async function runCli(argv: string[], store: LibrarianStore): Promise<CliResult> {
  const [command, ...rest] = argv;

  if (!command) return { stdout: usage(), exitCode: 1 };
  if (command === "help" || command === "--help" || command === "-h") {
    return { stdout: usage(), exitCode: 0 };
  }
  if (command === "rebuild") {
    store.reindex();
    return {
      stdout: `Rebuilt the memory index in ${store.dataDir}`,
      exitCode: 0,
    };
  }
  if (command === "seed") {
    seed(store);
    return {
      stdout: `Seeded sample proposal and operating memory in ${store.dataDir}`,
      exitCode: 0,
    };
  }
  const topLevel = topLevelCommands[command];
  if (topLevel) {
    const { positionals, flags } = parseFlags(rest);
    return await topLevel(store, positionals, flags);
  }
  if (command === "handoffs") return await runHandoffsCommand(rest, store);
  if (command === "refs") return await runRefsCommand(rest, store);
  if (command === "auth") return await runAuthCommand(rest, store);
  return { stdout: `Unknown command: ${command}\n\n${usage()}`, exitCode: 1 };
}

async function runAuthCommand(args: string[], store: LibrarianStore): Promise<CliResult> {
  const [verb, ...rest] = args;
  if (!verb) return { stdout: authUsage(), exitCode: 1 };
  if (verb === "help" || verb === "--help") return { stdout: authUsage(), exitCode: 0 };

  const handler = authVerbs[verb];
  if (!handler) {
    return { stdout: `Unknown auth verb: ${verb}\n\n${authUsage()}`, exitCode: 1 };
  }

  const { positionals, flags } = parseFlags(rest);
  try {
    return await handler(store, positionals, flags);
  } catch (error) {
    return { stdout: `Error: ${(error as Error).message}`, exitCode: 1 };
  }
}

// Reference ingestion (spec 073). Mirrors the handoffs dispatcher: a bare
// `refs` and an unknown verb both print the verb usage, not the top-level one.
async function runRefsCommand(args: string[], store: LibrarianStore): Promise<CliResult> {
  const [verb, ...rest] = args;
  if (!verb) return { stdout: refsUsage(), exitCode: 1 };
  if (verb === "help" || verb === "--help") return { stdout: refsUsage(), exitCode: 0 };

  const handler = refsVerbs[verb];
  if (!handler) {
    return { stdout: `Unknown refs verb: ${verb}\n\n${refsUsage()}`, exitCode: 1 };
  }

  const { positionals, flags } = parseFlags(rest);
  try {
    return await handler(store, positionals, flags);
  } catch (error) {
    return { stdout: `Error: ${(error as Error).message}`, exitCode: 1 };
  }
}

async function runHandoffsCommand(args: string[], store: LibrarianStore): Promise<CliResult> {
  const [verb, ...rest] = args;
  if (!verb) return { stdout: handoffsUsage(), exitCode: 1 };
  if (verb === "help" || verb === "--help") return { stdout: handoffsUsage(), exitCode: 0 };

  const handler = handoffVerbs[verb];
  if (!handler) {
    return { stdout: `Unknown handoffs verb: ${verb}\n\n${handoffsUsage()}`, exitCode: 1 };
  }

  const { positionals, flags } = parseFlags(rest);
  try {
    return await handler(store, positionals, flags);
  } catch (error) {
    return { stdout: `Error: ${(error as Error).message}`, exitCode: 1 };
  }
}

function seed(store: LibrarianStore): void {
  const existing = store.listAll({});
  if (existing.length) return;
  // Bootstrap memories are placed by a system process, not an interactive
  // agent — attribute them to the reserved `system-migration` actor (§6) so
  // they don't masquerade as a bare `system` id near the system-* namespace.
  store.createMemory({
    agent_id: SYSTEM_ACTOR_IDS.migration,
    title: "The Librarian protects identity memory",
    body: "Identity and relationship memories should be proposed for review rather than written directly by agents.",
    category: "tools",
    visibility: "common",
    scope: "tool",
    confidence: "strong",
    tags: ["librarian", "policy"],
  });
  store.createMemory({
    agent_id: SYSTEM_ACTOR_IDS.migration,
    title: "User identity context belongs in proposals first",
    body: "The user wants durable identity and relationship context preserved carefully, without agents silently rewriting it.",
    category: "identity",
    visibility: "common",
    scope: "global",
    confidence: "working",
    tags: ["identity", "protected"],
  });
}

export function usage(): string {
  return [
    "Usage: the-librarian <command>",
    "",
    "Commands:",
    "  rebuild                       Rebuild the memory index from stored data",
    "  seed                          Seed sample memories (no-op if any exist)",
    "  backup                        Push the memory vault to the configured GitHub remote",
    "  restore [--secret-key <hex>] [--force]",
    "                                Clone the backup remote into the data dir (re-supply the master key)",
    "  export --vault                Print the Markdown ZIP as base64 for the host CLI",
    "  export [--format ndjson|json] Dump memories to stdout",
    "  migrate-data-dir [--data-dir <path>]",
    "                                Migrate a pre-1.0 data dir (reports, never deletes)",
    "  handoffs <verb>               Inspect cross-harness handoffs (see 'handoffs help')",
    "  refs <verb>                   File reference documents (see 'refs help')",
    "  auth <verb>                   Set up or recover dashboard auth (see 'auth help')",
  ].join("\n");
}

export function handoffsUsage(): string {
  return [
    "Usage: the-librarian handoffs <verb> [args] [flags]",
    "",
    "Verbs:",
    "  list                          List handoffs (default: unclaimed)",
    "  show <handoff_id>             Show a single handoff (including its document)",
    "  purge <handoff_id>            Admin-only — hard-delete a handoff row",
    "",
    "Common flags:",
    "  --project <key>               Filter by project_key",
    "  --cwd <path>                  Filter by cwd",
    "  --harness <name>              Filter by created_in_harness",
    "  --limit <n>                   list: max rows (default 20, max 100)",
    "  --include-claimed             list: include already-claimed handoffs (default: hide)",
    "  --admin                       purge: required",
    "  --json                        Emit JSON instead of prose",
  ].join("\n");
}
