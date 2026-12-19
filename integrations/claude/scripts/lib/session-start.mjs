// Claude Code `SessionStart` pure orchestrator (testable without CLI side effects).

import { resolveDataDir } from "./capture.mjs";
import {
  fetchPrimer,
  loadSettings,
  refreshShelfPolicy,
  withPolicyBanner,
} from "./capture-helpers.mjs";

export async function runSessionStart(env, deps = {}) {
  try {
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const settings = deps.settings ?? loadSettings(env);
    const [primer, policy] = await Promise.all([
      fetchPrimer(settings, fetchImpl),
      refreshShelfPolicy(settings, resolveDataDir(env), fetchImpl),
    ]);
    const out = withPolicyBanner(primer, policy);
    return out ? `${out}\n` : "";
  } catch {
    return "";
  }
}
