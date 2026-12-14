// Claude Code `SessionStart` pure orchestrator (testable without CLI side effects).

import { resolveDataDir } from "./capture.mjs";
import { fetchPrimer, refreshShelfPolicy, withPolicyBanner } from "./capture-helpers.mjs";

export async function runSessionStart(env, deps = {}) {
  try {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const [primer, policy] = await Promise.all([
      fetchPrimer(env, fetchImpl),
      refreshShelfPolicy(env, resolveDataDir(env), fetchImpl),
    ]);
    const out = withPolicyBanner(primer, policy);
    return out ? `${out}\n` : "";
  } catch {
    return "";
  }
}
