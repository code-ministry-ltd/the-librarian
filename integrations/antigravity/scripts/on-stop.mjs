#!/usr/bin/env node
// Antigravity `Stop` hook entry — thin fail-soft shell over `runCapture`.
// Always emits `{"decision":"allow"}` (hooks.md required `decision` field) and
// exits 0 so the agent loop is never blocked.

import process from "node:process";
import { runCapture } from "./lib/capture.mjs";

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
    return;
  }
  try {
    await runCapture(hook, process.env);
  } catch {
    // Swallowed — runCapture logs known failures to capture.log only.
  }
}

main()
  .catch(() => {
    // Absolute backstop: never propagate.
  })
  .finally(() => {
    process.stdout.write('{"decision":"allow"}\n');
    process.exit(0);
  });
