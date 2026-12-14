// Codex `SessionStart` primer delivery (v2 — zero unsolicited journal injection).

import { resolveDataDir } from "./capture.mjs";
import { fetchPrimer, probeHealthz, writeServerPolicy } from "./capture-helpers.mjs";

export async function runSessionStart(hook, env, deps = {}) {
  try {
    if (hook && hook.agent_id) return null;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const [primer, health] = await Promise.all([
      fetchPrimer(env, fetchImpl),
      probeHealthz(env, fetchImpl),
    ]);
    if (health.reachable) {
      writeServerPolicy(resolveDataDir(env), { allowPrivateMode: health.allowPrivateMode });
    }
    if (!primer) return null;
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: primer },
    });
  } catch {
    return null;
  }
}
