// System-prompt awareness and optional v2 primer injection for Cordis harnesses
// (Aeven and DeepSeek Harness). Zero unsolicited session-start journal injection.
//
// Both harnesses share `ctx.systemPrompt.section({ name, order, text, interpolate: false })`.
// Setting `interpolate: false` guarantees `{{...}}` sequences in the primer or
// user Global AGENTS.md addendum are rendered literally, never template-expanded.

import {
  DEFAULT_PRIMER_FALLBACK,
  privateModeBanner,
  probeShelfPolicy,
} from "./capture-helpers.mjs";
import type { RuntimeConfig } from "./config.js";
import { fetchPrimer, probeHealthz, type HealthzStatus } from "./http.js";
import type { CordisSystemPromptService } from "./types.js";

export const FALLBACK_PRIMER: string = DEFAULT_PRIMER_FALLBACK;

export interface PromptState {
  readonly health: HealthzStatus;
  readonly text: string;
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
 * Probe `/healthz`, fetch the optional v2 primer (with Bearer auth), and return
 * the combined system-prompt section text. Never injects a journal. Never throws.
 */
export async function buildPromptState(
  runtime: RuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PromptState> {
  const emptyHealth: HealthzStatus = {
    reachable: false,
    captureEnabled: false,
    allowPrivateMode: true,
  };
  if (!runtime.configured || !runtime.origin || !runtime.token) {
    return { health: emptyHealth, text: "" };
  }

  const [healthz, policy] = await Promise.all([
    probeHealthz(runtime.origin, runtime.timeoutMs, fetchImpl),
    // The authenticated shelf policy is per account (an org member gets their org's policy);
    // `/healthz` is anonymous and cannot know it.
    probeShelfPolicy(
      { LIBRARIAN_MCP_URL: `${runtime.origin}/mcp`, LIBRARIAN_AGENT_TOKEN: runtime.token },
      fetchImpl,
    ),
  ]);
  const health: HealthzStatus = {
    ...healthz,
    allowPrivateMode: policy.reachable ? policy.allowPrivateMode : healthz.allowPrivateMode,
  };
  const sections: string[] = [
    buildAwarenessBanner(runtime, health),
    privateModeBanner({
      allowPrivateMode: health.allowPrivateMode,
      orgName: policy.orgName,
    }),
  ];

  if (runtime.injectPrimer) {
    const fetchedPrimer = health.reachable
      ? await fetchPrimer(runtime.origin, runtime.token, runtime.timeoutMs, fetchImpl)
      : "";
    sections.push(fetchedPrimer || FALLBACK_PRIMER);
  }

  return {
    health,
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
