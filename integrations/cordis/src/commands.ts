// Cordis human slash commands (`/continue` and `/toggle-private`) for The Librarian 2.0.
//
// Aligned verbatim with `integrations/pi/extensions/librarian/commands.ts` and
// the sacred cross-harness contract in AGENTS.md §6.
// Mounted optionally via `ctx.inject(['commands'], ...)` so headless/SDK
// compositions without a command registry load cleanly without error.

import { randomUUID } from "node:crypto";
import { privateModeRefusal, type ServerPolicy } from "./capture-helpers.mjs";
import { PRIVATE_OFF_MARKER, PRIVATE_ON_MARKER, type PrivateModeRegistry } from "./private-mode.js";
import type { CordisCommandRuntime, CordisUserMessage } from "./types.js";

const CONTINUE_PROMPT =
  'Call `list_sessions` with `limit: 10` and `sort: "newest"` (or filter by the user\'s hint), ' +
  "present a numbered list with title/summary, harness, project, machine, date, and turn count " +
  "— never auto-select unless unambiguous — then call `read_session` with " +
  '`{ "reads": [{ "session_id": "<chosen>", "mode": "resume" }] }` and summarize where the work left off.';

const TOGGLE_ON_TEXT =
  `Private mode is ON. ${PRIVATE_ON_MARKER} — capture hooks strip all prose, tool calls, ` +
  "project names, and real session IDs client-side before upload (anonymous token counts continue " +
  "unless an organisation admin disables private mode). Read-only search tools (`list_sessions`, " +
  "`search_sessions`, `read_session`, `query_sessions`) remain available; note that search queries " +
  "reach the Librarian server's request logs. Remain in this state until explicitly toggled off.";

const TOGGLE_OFF_TEXT = `Private mode is OFF. ${PRIVATE_OFF_MARKER} — normal automatic transcript capture resumed forward-only.`;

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
  getPolicy: () => ServerPolicy = () => ({ allowPrivateMode: true }),
): () => void {
  const disposers: Array<() => void> = [];

  disposers.push(
    commands.register({
      name: "continue",
      description:
        "Pick up a recent session from this or another harness via read_session(mode=resume)",
      input: { hint: "[session_id or hint]" },
      handler: ({ agent, rawInput }) => {
        const note = rawInput.trim();
        const prompt = note ? `${CONTINUE_PROMPT}\n\nUser input: ${note}` : CONTINUE_PROMPT;
        agent.followup(createUserFollowup(prompt));
        return { kind: "success", text: "Queued continue request." };
      },
    }),
  );

  disposers.push(
    commands.register({
      name: "toggle-private",
      description: "Toggle in-conversation Librarian private mode (client-side stripping)",
      handler: ({ agent }) => {
        const policy = getPolicy();
        if (!policy.allowPrivateMode) {
          return { kind: "error", text: privateModeRefusal(policy) };
        }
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
