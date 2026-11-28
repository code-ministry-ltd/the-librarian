#!/usr/bin/env node
// Antigravity `SessionStart` journal hook entry — fetches the recent journal
// window (capped at 9,500 chars) and injects it via `injectSteps`. Emits `{}`
// and exits 0 on any failure or when disabled.

import process from "node:process";
import { formatInjectSteps } from "./lib/banner.mjs";
import { fetchJournal } from "./lib/journal.mjs";

async function main() {
  const text = await fetchJournal(process.env);
  process.stdout.write(`${formatInjectSteps(text)}\n`);
}

main()
  .catch(() => {
    process.stdout.write("{}\n");
  })
  .finally(() => {
    process.exit(0);
  });
