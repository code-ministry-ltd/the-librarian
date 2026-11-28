// System-prompt awareness, recent journal window, and optional primer injection
// for Cordis harnesses (Aeven and DeepSeek Harness).
//
// Both harnesses share `ctx.systemPrompt.section({ name, order, text, interpolate: false })`.
// Setting `interpolate: false` guarantees `{{...}}` sequences in user journal
// entries or the primer addendum are rendered literally, never template-expanded.

import type { RuntimeConfig } from "./config.js";
import { fetchJournal, fetchPrimer, probeHealthz, type HealthzStatus } from "./http.js";
import type { CordisSystemPromptService } from "./types.js";

const TRIMMED_NOTE =
  "Older entries were left out to fit — call the `journal` tool to read further back.";

export const FALLBACK_PRIMER = `You are connected to The Librarian, memory shared across sessions and agents.

- Call \`recall\` before answering when earlier context may exist, and after a compaction or context reset. If \`recall\` doesn't answer your question but you find the answer another way, \`remember\` what you found.
- Otherwise call \`remember\` only for something that will matter later and isn't obvious from the working directory. Conversations may be harvested automatically, so don't save routine facts.
- If a recalled memory is factually wrong or outdated, call \`flag_memory\` and say what's true now.
- \`search_references\` searches long documents; \`journal\` covers past conversations.
- Use handoffs (\`store_handoff\`, \`list_handoffs\`, \`claim_handoff\`) only when the user asks.
- If the user asks to go private or off the record (or \`[librarian:private=on]\` is active), stop calling \`remember\`, \`store_handoff\` and \`flag_memory\` until switched back (\`[librarian:private=off]\`). Recall and search still work, and are logged.
- If The Librarian is unreachable, carry on without it.`;

export interface PromptState {
  readonly health: HealthzStatus;
  readonly text: string;
}

/**
 * Keep the journal window under `limit` characters by dropping the oldest `## `
 * blocks first (same strategy as the Pi and Claude adapters).
 */
export function fitJournal(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const parts = text.split(/\n(?=## )/);
  const header = parts.shift() ?? "";
  const blocks = parts.filter((b) => !b.startsWith(TRIMMED_NOTE)).map((b) => b.trimEnd());
  const render = (kept: string[]): string =>
    `${header.trimEnd()}\n\n${kept.join("\n\n")}\n\n${TRIMMED_NOTE}\n`;
  let start = 0;
  while (start < blocks.length - 1 && render(blocks.slice(start)).length > limit) start += 1;
  const out = render(blocks.slice(start));
  return out.length <= limit ? out : out.slice(0, limit);
}

function buildAwarenessBanner(runtime: RuntimeConfig, health: HealthzStatus): string {
  if (!health.reachable) {
    return "The Librarian is configured but currently unreachable; carry on without it.";
  }
  const parts = ["The Librarian is connected (MCP tools under `mcp__librarian__*`)."];
  if (!runtime.autoSave) {
    parts.push("Automatic capture is off on this machine (`LIBRARIAN_AUTO_SAVE=false`).");
  } else if (!health.captureEnabled) {
    parts.push(
      "Automatic capture is disabled on the server (enable intake or journal in the dashboard).",
    );
  }
  return parts.join(" ");
}

/**
 * Probe `/healthz`, fetch the optional primer and recent journal window, and
 * return the combined system-prompt section text. Never throws.
 */
export async function buildPromptState(
  runtime: RuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<PromptState> {
  const emptyHealth: HealthzStatus = {
    reachable: false,
    captureEnabled: false,
    journalSupported: false,
  };
  if (!runtime.configured || !runtime.origin || !runtime.token) {
    return { health: emptyHealth, text: "" };
  }

  const health = await probeHealthz(runtime.origin, runtime.timeoutMs, fetchImpl);
  const sections: string[] = [buildAwarenessBanner(runtime, health)];

  if (runtime.injectPrimer) {
    const fetchedPrimer = health.reachable
      ? await fetchPrimer(runtime.origin, runtime.timeoutMs, fetchImpl)
      : "";
    sections.push(fetchedPrimer || FALLBACK_PRIMER);
  }

  if (runtime.injectJournal && health.reachable && health.journalSupported) {
    const rawJournal = await fetchJournal(
      runtime.origin,
      runtime.token,
      runtime.maxJournalChars,
      runtime.timeoutMs,
      fetchImpl,
    );
    if (rawJournal) {
      sections.push(fitJournal(rawJournal, runtime.maxJournalChars));
    }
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
