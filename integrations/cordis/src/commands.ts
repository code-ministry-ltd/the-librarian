// Cordis human slash commands (`/handoff`, `/takeover`, `/toggle-private`).
//
// Aligned verbatim with `docs/slash-commands.md` and `integrations/pi/extensions/librarian/commands.ts`.
// Mounted optionally via `ctx.inject(['commands'], ...)` so headless/SDK
// compositions without a command registry load cleanly without error.

import { randomUUID } from "node:crypto";
import { PRIVATE_OFF_MARKER, PRIVATE_ON_MARKER, type PrivateModeRegistry } from "./private-mode.js";
import type { CordisCommandRuntime, CordisUserMessage } from "./types.js";

const HANDOFF_PROMPT =
  "Author a five-section handoff document with these exact headings: " +
  "`## Start & intent`, `## Journey`, `## Current state`, `## What's left`, " +
  "`## Open questions`. Then call `store_handoff` with the document (plus " +
  "project_key / cwd / harness when known) and report the returned handoff_id. " +
  "While private mode is on, ask for explicit user confirmation before writing anything.";

const TAKEOVER_PROMPT =
  "Call `list_handoffs` scoped to the current project_key + cwd (drop filters " +
  "to broaden when nothing matches), present the candidates to the user — " +
  "never auto-select — then `claim_handoff` the chosen id and continue the " +
  "work its document describes. If the user supplied a handoff id, claim it directly.";

const TOGGLE_ON_TEXT =
  `Private mode is ON. ${PRIVATE_ON_MARKER} — do not call \`remember\`, ` +
  "`store_handoff`, or `flag_memory` until told otherwise. `recall`, " +
  "`search_references` and `journal` stay allowed; note that read queries still reach the " +
  "Librarian server's logs. Private mode is an in-conversation instruction; " +
  "the server cannot verify its marker. A curator review queued by a flag " +
  "from public context may still correct that memory after switching private; " +
  "the toggle does not cancel queued work. Remain in this state until explicitly toggled off.";

const TOGGLE_OFF_TEXT = `Private mode is OFF. ${PRIVATE_OFF_MARKER} — normal operation resumed.`;

function createUserFollowup(text: string): CordisUserMessage {
  return Object.freeze({
    id: randomUUID(),
    role: "user" as const,
    content: Object.freeze([Object.freeze({ type: "text" as const, text })]),
    source: Object.freeze({ kind: "user" as const }),
  });
}

function createPluginNotice(text: string, summary: string): CordisUserMessage {
  return Object.freeze({
    id: randomUUID(),
    role: "user" as const,
    content: Object.freeze([Object.freeze({ type: "text" as const, text })]),
    source: Object.freeze({
      kind: "plugin" as const,
      plugin: "the-librarian",
      form: "notice",
      summary,
    }),
  });
}

export function registerCommands(
  commands: CordisCommandRuntime,
  privateMode: PrivateModeRegistry,
): () => void {
  const disposers: Array<() => void> = [];

  disposers.push(
    commands.register({
      name: "handoff",
      description: "Author and persist a cross-harness handoff document",
      input: { hint: "[optional note]" },
      handler: ({ agent, rawInput }) => {
        const note = rawInput.trim();
        const prompt = note ? `${HANDOFF_PROMPT}\n\nUser input: ${note}` : HANDOFF_PROMPT;
        agent.followup(createUserFollowup(prompt));
        return { kind: "success", text: "Queued handoff request." };
      },
    }),
  );

  disposers.push(
    commands.register({
      name: "takeover",
      description: "Pick up a handoff from another agent / harness",
      input: { hint: "[handoff_id]" },
      handler: ({ agent, rawInput }) => {
        const note = rawInput.trim();
        const prompt = note ? `${TAKEOVER_PROMPT}\n\nUser input: ${note}` : TAKEOVER_PROMPT;
        agent.followup(createUserFollowup(prompt));
        return { kind: "success", text: "Queued takeover request." };
      },
    }),
  );

  disposers.push(
    commands.register({
      name: "toggle-private",
      description: "Toggle in-conversation private mode (no server state)",
      handler: ({ agent }) => {
        const active = privateMode.toggle(agent.session.id);
        const text = active ? TOGGLE_ON_TEXT : TOGGLE_OFF_TEXT;
        const summary = active ? "The Librarian private mode ON" : "The Librarian private mode OFF";
        agent.inject(createPluginNotice(text, summary));
        return { kind: "success", text };
      },
    }),
  );

  return () => {
    for (const dispose of disposers) dispose();
  };
}
