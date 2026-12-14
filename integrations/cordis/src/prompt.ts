// System-prompt awareness and optional v2 primer injection for Cordis harnesses
// (Aeven and DeepSeek Harness). Zero unsolicited session-start journal injection.
//
// Both harnesses share `ctx.systemPrompt.section({ name, order, text, interpolate: false })`.
// Setting `interpolate: false` guarantees `{{...}}` sequences in the primer or
// user Global AGENTS.md addendum are rendered literally, never template-expanded.

import {
  applyLocalPolicy,
  DEFAULT_PRIMER_FALLBACK,
  defaultDataDir,
  type EffectivePolicy,
  privateModeBanner,
  readServerPolicy,
  refreshShelfPolicy,
} from "./capture-helpers.mjs";
import type { RuntimeConfig } from "./config.js";
import { fetchPrimer, probeHealthz, type HealthzStatus } from "./http.js";
import type { CordisSystemPromptService } from "./types.js";

export const FALLBACK_PRIMER: string = DEFAULT_PRIMER_FALLBACK;

export interface PromptState {
  readonly health: HealthzStatus;
  /** Effective private-mode policy: the shelf's (org) policy plus the local override. */
  readonly policy: EffectivePolicy;
  readonly text: string;
}

/** Where Cordis caches the last known shelf policy (`~/.librarian/cordis-plugin-data`). */
export function cordisDataDir(env: Record<string, string | undefined> = process.env): string {
  return defaultDataDir(env, "cordis");
}

function policyEnv(runtime: RuntimeConfig): Record<string, string | undefined> {
  return {
    LIBRARIAN_MCP_URL: runtime.origin ? `${runtime.origin}/mcp` : undefined,
    LIBRARIAN_AGENT_TOKEN: runtime.token || undefined,
    // `runtime.allowPrivateMode` already folds in config and LIBRARIAN_ALLOW_PRIVATE_MODE.
    LIBRARIAN_ALLOW_PRIVATE_MODE: runtime.allowPrivateMode ? undefined : "false",
  };
}

/**
 * The last known policy, read synchronously from the on-disk cache, so private mode is
 * already refused at startup (before the session-start refresh resolves) and when offline.
 */
export function cachedPolicy(runtime: RuntimeConfig, dataDir: string): EffectivePolicy {
  return applyLocalPolicy(policyEnv(runtime), readServerPolicy(dataDir));
}

function buildAwarenessBanner(runtime: RuntimeConfig, health: HealthzStatus): string {
  if (!health.reachable) {
    return "The Librarian is configured but currently unreachable; carry on without it.";
  }
  const parts = ["The Librarian is connected (read-only MCP tools under `mcp__librarian__*`)."];
  if (!runtime.autoSave) {
    parts.push("Automatic capture is off on this machine (`LIBRARIAN_AUTO_SAVE=false`).");
  } else if (!health.captureEnabled) {
    parts.push("Automatic capture is disabled on the server.");
  }
  return parts.join(" ");
}

/**
 * Probe `/healthz`, refresh the authenticated shelf policy (cached on disk; the last known
 * policy stands when unreachable), fetch the optional v2 primer (with Bearer auth), and
 * return the combined system-prompt section text. Never injects a journal. Never throws.
 */
export async function buildPromptState(
  runtime: RuntimeConfig,
  fetchImpl: typeof fetch = fetch,
  dataDir: string = cordisDataDir(),
): Promise<PromptState> {
  const emptyHealth: HealthzStatus = { reachable: false, captureEnabled: false };
  if (!runtime.configured || !runtime.origin || !runtime.token) {
    return { health: emptyHealth, policy: cachedPolicy(runtime, dataDir), text: "" };
  }

  const [health, policy] = await Promise.all([
    probeHealthz(runtime.origin, runtime.timeoutMs, fetchImpl),
    // The authenticated shelf policy is per account (an org member gets their org's policy).
    refreshShelfPolicy(policyEnv(runtime), dataDir, fetchImpl),
  ]);
  const sections: string[] = [buildAwarenessBanner(runtime, health), privateModeBanner(policy)];

  if (runtime.injectPrimer) {
    const fetchedPrimer = health.reachable
      ? await fetchPrimer(runtime.origin, runtime.token, runtime.timeoutMs, fetchImpl)
      : "";
    sections.push(fetchedPrimer || FALLBACK_PRIMER);
  }

  return {
    health,
    policy,
    text: sections.filter(Boolean).join("\n\n"),
  };
}

/**
 * Register a single `the-librarian` section on `ctx.systemPrompt` with
 * `interpolate: false`. Returns the Cordis effect disposer.
 */
export function registerPromptSection(
  systemPrompt: CordisSystemPromptService,
  runtime: RuntimeConfig,
  getText: () => string,
): () => void {
  return systemPrompt.section({
    name: "the-librarian",
    order: runtime.sectionOrder,
    interpolate: false,
    text: () => getText(),
  });
}
