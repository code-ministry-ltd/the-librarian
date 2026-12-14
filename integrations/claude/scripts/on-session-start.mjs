#!/usr/bin/env node
// Claude Code `SessionStart` CLI entrypoint — thin shell over `lib/session-start.mjs`.

import process from "node:process";
import { runSessionStart } from "./lib/session-start.mjs";

async function main() {
  const out = await runSessionStart(process.env);
  if (out) process.stdout.write(out);
}

main()
  .catch(() => {
    // Fail-soft: never block session startup.
  })
  .finally(() => {
    process.exit(0);
  });
