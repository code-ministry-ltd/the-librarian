#!/usr/bin/env node
// Antigravity `SessionStart` hook entry — emits the awareness + capture-status
// banner using Antigravity's `injectSteps` JSON contract. Always exits 0.

import process from "node:process";
import { buildBanner, formatInjectSteps, probeShipping, probeStatus } from "./lib/banner.mjs";
import { resolveDataDir } from "./lib/capture.mjs";
import { writeServerFeatures } from "./lib/journal.mjs";

async function main() {
  let status;
  try {
    status = await probeStatus(process.env);
  } catch {
    status = { reachable: false };
  }

  if (status.reachable) {
    try {
      writeServerFeatures(resolveDataDir(process.env), {
        journalSupported: status.journalSupported === true,
      });
    } catch {
      // fail-soft
    }
  }

  let shipping;
  try {
    shipping = probeShipping(resolveDataDir(process.env));
  } catch {
    shipping = undefined;
  }

  let out = "{}";
  try {
    const text = buildBanner({ status, env: process.env, shipping });
    out = formatInjectSteps(text);
  } catch {
    out = "{}";
  }

  process.stdout.write(`${out}\n`);
}

main()
  .catch(() => {
    process.stdout.write("{}\n");
  })
  .finally(() => {
    process.exit(0);
  });
