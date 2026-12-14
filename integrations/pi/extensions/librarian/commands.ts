// Native Pi slash commands for The Librarian 2.0 (`/toggle-private` + `/continue`).

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  PRIVATE_OFF,
  PRIVATE_ON,
  privateModeRefusal,
  type ServerPolicy,
} from "./capture-helpers.mjs";

const CONTINUE_PROMPT =
  'Call `list_sessions` with `limit: 10` and `sort: "newest"` (or filter by the user\'s hint), ' +
  "present a numbered list with title/summary, harness, project, machine, date, and turn count " +
  "— never auto-select unless unambiguous — then call `read_session` with " +
  '`{ "reads": [{ "session_id": "<chosen>", "mode": "resume" }] }` and summarize where the work left off.';

const TOGGLE_ON =
  `Private mode is ON. \`${PRIVATE_ON}\` — capture hooks strip all prose, tool calls, ` +
  "project names, and real session IDs client-side before upload (anonymous token counts continue " +
  "unless an organisation admin disables private mode). Read-only search tools (`list_sessions`, " +
  "`search_sessions`, `read_session`, `query_sessions`) remain available; note that search queries " +
  "reach the Librarian server's request logs. Remain in this state until explicitly toggled off.";

const TOGGLE_OFF = `Private mode is OFF. \`${PRIVATE_OFF}\` — normal automatic transcript capture resumed forward-only.`;

const TOGGLE_PROMPT =
  "Toggle in-conversation private mode. Scan for the most recent " +
  `\`[librarian:private=on|off]\` marker and emit the inverse. If ON: emit \`${TOGGLE_OFF}\`. ` +
  `If OFF or no marker: emit \`${TOGGLE_ON}\`.`;

export const COMMAND_SPECS = [
  {
    name: "continue",
    description:
      "Pick up a recent session from this or another harness via read_session(mode=resume)",
    prompt: CONTINUE_PROMPT,
  },
  {
    name: "toggle-private",
    description: "Toggle in-conversation Librarian private mode (client-side stripping)",
    prompt: TOGGLE_PROMPT,
  },
] as const;

export function registerCommands(
  pi: ExtensionAPI,
  getPolicy: () => Promise<ServerPolicy> = async () => ({ allowPrivateMode: true }),
): void {
  for (const spec of COMMAND_SPECS) {
    pi.registerCommand(spec.name, {
      description: spec.description,
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        if (spec.name === "toggle-private") {
          const policy = await getPolicy().catch(() => ({ allowPrivateMode: true }));
          if (!policy.allowPrivateMode) {
            // Org (or local) policy: never emit the marker; capture continues, the user decides.
            ctx.ui.notify(privateModeRefusal(policy), "warning");
            return;
          }
        }
        const input = args.trim();
        pi.sendUserMessage(input ? `${spec.prompt}\n\nUser input: ${input}` : spec.prompt);
      },
    });
  }
}
