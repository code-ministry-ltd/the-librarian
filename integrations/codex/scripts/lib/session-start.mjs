// Codex `SessionStart` primer delivery (v2 — zero unsolicited journal injection).

import { resolveDataDir } from "./capture.mjs";
import { fetchPrimer, refreshShelfPolicy, withPolicyBanner } from "./capture-helpers.mjs";

export async function runSessionStart(hook, env, deps = {}) {
  try {
    if (hook && hook.agent_id) return null;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const [primer, policy] = await Promise.all([
      fetchPrimer(env, fetchImpl),
      refreshShelfPolicy(env, resolveDataDir(env), fetchImpl),
    ]);
    const context = withPolicyBanner(primer, policy);
    if (!context) return null;
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
    });
  } catch {
    return null;
  }
}
