#!/usr/bin/env node
// Antigravity `SessionStart` hook entry — drains stdin with a 2.5 s no-hang
// guard, skips subagents, and emits the awareness + capture-status banner via
// Antigravity's `injectSteps` JSON contract. Always exits 0.

import process from "node:process";
import { buildBanner, formatInjectSteps, probeShipping, probeStatus } from "./lib/banner.mjs";
import { resolveDataDir } from "./lib/capture.mjs";
import { writeServerFeatures } from "./lib/journal.mjs";

function readStdin(timeoutMs = 2500) {
  return new Promise((resolve) => {
    let data = "";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    const timer = setTimeout(() => finish(data), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => finish(data));
    process.stdin.on("error", () => finish(data));
  });
}

function isSubagent(hook) {
  return Boolean(
    hook &&
    typeof hook === "object" &&
    (hook.agentId || hook.agent_id || hook.parentConversationId || hook.parent_conversation_id),
  );
}

async function main() {
  const raw = await readStdin();
  let hook = {};
  try {
    hook = raw ? JSON.parse(raw) : {};
  } catch {
    hook = {};
  }

  if (isSubagent(hook)) {
    process.stdout.write("{}\n");
    return;
  }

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
