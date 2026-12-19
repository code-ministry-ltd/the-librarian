// Antigravity `SessionStart` pure orchestrator (testable without CLI side effects).

import { resolveDataDir } from "./capture.mjs";
import {
  fetchPrimer,
  loadSettings,
  refreshShelfPolicy,
  withPolicyBanner,
} from "./capture-helpers.mjs";

export function isSubagentHook(hook) {
  return Boolean(
    hook &&
    typeof hook === "object" &&
    (hook.agentId || hook.agent_id || hook.parentConversationId || hook.parent_conversation_id),
  );
}

export function formatInjectSteps(text) {
  if (typeof text !== "string" || !text.trim()) return "{}";
  return JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: text.trim() } }],
  });
}

export async function runSessionStart(hook, env, deps = {}) {
  try {
    if (isSubagentHook(hook)) return "{}";
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const settings = deps.settings ?? loadSettings(env);
    const [primer, policy] = await Promise.all([
      fetchPrimer(settings, fetchImpl),
      refreshShelfPolicy(settings, resolveDataDir(env), fetchImpl),
    ]);
    return formatInjectSteps(withPolicyBanner(primer, policy));
  } catch {
    return "{}";
  }
}
