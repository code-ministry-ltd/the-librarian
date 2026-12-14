// OpenCode v2 primer & policy injector — caches `GET /primer.md` once per
// session so the system prompt remains byte-stable for prompt caching, and
// probes `/healthz` once for org `allow_private_mode` policy. Zero journals.

import { fetchPrimer, probeHealthz } from "./capture-helpers.mjs";

export function makePrimerInjector({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  /** @type {Map<string, Promise<string>>} */
  const primerBySession = new Map();
  let healthPromise = null;

  function getHealth() {
    if (!healthPromise) {
      healthPromise = probeHealthz(env, fetchImpl).catch(() => ({
        reachable: false,
        allowPrivateMode: true,
      }));
    }
    return healthPromise;
  }

  return {
    async systemFor(sessionID) {
      if (!sessionID || typeof sessionID !== "string") return "";
      let p = primerBySession.get(sessionID);
      if (!p) {
        p = fetchPrimer(env, fetchImpl).catch(() => "");
        primerBySession.set(sessionID, p);
      }
      return p;
    },

    async allowPrivateMode() {
      const h = await getHealth();
      return h.allowPrivateMode !== false;
    },
  };
}
