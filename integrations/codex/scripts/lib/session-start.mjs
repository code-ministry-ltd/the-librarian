// Codex `SessionStart` primer delivery (v2 — zero unsolicited journal injection).

import { resolveDataDir } from "./capture.mjs";
import {
  fetchPrimer,
  loadSettings,
  refreshShelfPolicy,
  withPolicyBanner,
} from "./capture-helpers.mjs";

export async function runSessionStart(hook, env, deps = {}) {
  try {
    if (hook && hook.agent_id) return null;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const settings = deps.settings ?? loadSettings(env);
    const [primer, policy] = await Promise.all([
      fetchPrimer(settings, fetchImpl),
      refreshShelfPolicy(settings, resolveDataDir(env), fetchImpl),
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
