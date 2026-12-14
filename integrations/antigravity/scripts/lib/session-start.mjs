// Antigravity `SessionStart` pure orchestrator (testable without CLI side effects).

import { resolveDataDir } from "./capture.mjs";
import { fetchPrimer, probeHealthz, writeServerPolicy } from "./capture-helpers.mjs";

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
    const [primer, health] = await Promise.all([
      fetchPrimer(env, fetchImpl),
      probeHealthz(env, fetchImpl),
    ]);
    if (health.reachable) {
      writeServerPolicy(resolveDataDir(env), { allowPrivateMode: health.allowPrivateMode });
    }
    return formatInjectSteps(primer);
  } catch {
    return "{}";
  }
}
