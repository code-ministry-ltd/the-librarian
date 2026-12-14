// OpenCode v2 primer & policy injector — caches `GET /primer.md` once per
// session so the system prompt remains byte-stable for prompt caching, and
// reads the authenticated `GET /shelf/policy` once for the org `allow_private_mode`
// policy (adding the private-mode banner when an org admin disabled it). The policy is
// cached on disk, so an org member who starts offline keeps the last known policy.
// Zero journals.

import {
  applyLocalPolicy,
  defaultDataDir,
  fetchPrimer,
  readServerPolicy,
  refreshShelfPolicy,
  withPolicyBanner,
} from "./capture-helpers.mjs";

export function makePrimerInjector({
  env = process.env,
  fetchImpl = globalThis.fetch,
  dataDir = defaultDataDir(env, "opencode"),
} = {}) {
  /** @type {Map<string, Promise<string>>} */
  const primerBySession = new Map();
  let policyPromise = null;

  function getPolicy() {
    if (!policyPromise) {
      policyPromise = refreshShelfPolicy(env, dataDir, fetchImpl).catch(() =>
        applyLocalPolicy(env, readServerPolicy(dataDir)),
      );
    }
    return policyPromise;
  }

  return {
    async systemFor(sessionID) {
      if (!sessionID || typeof sessionID !== "string") return "";
      let p = primerBySession.get(sessionID);
      if (!p) {
        p = Promise.all([fetchPrimer(env, fetchImpl), getPolicy()])
          .then(([primer, policy]) => withPolicyBanner(primer, policy))
          .catch(() => "");
        primerBySession.set(sessionID, p);
      }
      return p;
    },

    async allowPrivateMode() {
      const policy = await getPolicy();
      return policy.allowPrivateMode !== false;
    },
  };
}
