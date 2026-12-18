import {
  applyLocalPolicy,
  loadSettings,
  privacyConfirmation,
  privateModeRefusal,
  readServerPolicy,
  togglePrivacy,
} from "./capture-helpers.mjs";
import { resolveDataDir } from "./capture.mjs";
import { isSubagentHook } from "./session-start.mjs";

export function runPrivate(hook, env) {
  // Plan mode adds the /plan prefix even when the user picks the exact skill.
  if (
    isSubagentHook(hook) ||
    (hook.rootConversationId && hook.rootConversationId !== hook.conversationId) ||
    !/^(?:\/plan )?\/(?:librarian-capture:)?librarian-private$/.test(hook.lastUserInput?.trim())
  )
    return {};

  let message;
  try {
    const settings = loadSettings(env);
    if (!settings.configured) {
      message = "Run librarian install before using private mode.";
    } else {
      const policy = applyLocalPolicy(settings, readServerPolicy(resolveDataDir(env)));
      message = policy.allowPrivateMode
        ? privacyConfirmation(togglePrivacy(env, "antigravity", hook.conversationId))
        : privateModeRefusal(policy);
    }
  } catch {
    message = "The Librarian could not change privacy for this session.";
  }
  return {
    injectSteps: [{ errorMessage: { userMessage: message } }],
    terminationBehavior: "terminate",
  };
}
