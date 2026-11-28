#!/usr/bin/env node
// Antigravity `SessionStart` journal hook entry — drains stdin with a 2.5 s
// no-hang guard, skips subagents, fetches the recent journal window (capped at
// 9,500 chars), and injects it via `injectSteps`. Emits `{}` and exits 0 on any
// failure or when disabled.

import process from "node:process";
import { formatInjectSteps } from "./lib/banner.mjs";
import { fetchJournal } from "./lib/journal.mjs";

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
