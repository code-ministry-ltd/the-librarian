// Claude Code `SessionStart` pure orchestrator (testable without CLI side effects).

import { resolveDataDir } from "./capture.mjs";
import { fetchPrimer, probeHealthz, writeServerPolicy } from "./capture-helpers.mjs";

export async function runSessionStart(env, deps = {}) {
  try {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const [primer, health] = await Promise.all([
      fetchPrimer(env, fetchImpl),
      probeHealthz(env, fetchImpl),
    ]);
    if (health.reachable) {
      writeServerPolicy(resolveDataDir(env), { allowPrivateMode: health.allowPrivateMode });
    }
    return primer ? `${primer.trimEnd()}\n` : "";
  } catch {
    return "";
  }
}
