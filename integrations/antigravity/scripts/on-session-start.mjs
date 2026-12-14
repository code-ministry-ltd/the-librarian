#!/usr/bin/env node
// Antigravity `SessionStart` CLI entrypoint — thin shell over `lib/session-start.mjs`.
// Never imported by tests; always emits valid JSON and exits 0.

import process from "node:process";
import { runSessionStart } from "./lib/session-start.mjs";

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

async function main() {
  const raw = await readStdin();
  let hook;
  try {
    hook = raw ? JSON.parse(raw) : {};
  } catch {
    hook = {};
  }
  const out = await runSessionStart(hook, process.env);
  process.stdout.write(`${out}\n`);
}

main()
  .catch(() => {
    process.stdout.write("{}\n");
  })
  .finally(() => {
    process.exit(0);
  });
