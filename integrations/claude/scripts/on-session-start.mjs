#!/usr/bin/env node
// Claude Code `SessionStart` CLI entrypoint — thin shell over `lib/session-start.mjs`.

import process from "node:process";
import { resolveHookEnv } from "./lib/hook-env.mjs";
import { runSessionStart } from "./lib/session-start.mjs";

async function main() {
  const env = resolveHookEnv(process.argv.slice(2), process.env);
  if (!env) return;
  const out = await runSessionStart(env);
  if (out) process.stdout.write(out);
}

main()
  .catch(() => {
    // Fail-soft: never block session startup.
  })
  .finally(() => {
    process.exit(0);
  });
