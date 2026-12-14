// The Librarian 2.0 — Pi coding-agent extension.
//
// Exposes:
//   - The 4 sacred read-only MCP tools (`list_sessions`, `search_sessions`,
//     `read_session`, `query_sessions`) via `pi.registerTool`.
//   - The <=2 KB v2 Primer fetched from `GET /primer.md` (with Bearer auth,
//     fail-soft to static fallback) via `before_agent_start`. Zero journals.
//   - Client-redacted automatic capture (`agent_end`) with Pi token usage,
//     failure-aware tool breadcrumbs, `.librarianignore`, and client-side
//     private-mode stripping.
//   - `/toggle-private` and `/continue` slash commands.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCaptureHook, resolveDataDir } from "./capture.js";
import { probeHealthz, writeServerPolicy } from "./capture-helpers.mjs";
import { registerCommands } from "./commands.js";
import { readConfig } from "./config.js";
import { createMcpClient } from "./mcp-client.js";
import { createPrimerSource, registerPrimerHook } from "./primer.js";
import { registerLibrarianTools } from "./tools.js";

const CONFIG_HINT =
  "The Librarian is not configured. Set LIBRARIAN_MCP_URL and LIBRARIAN_AGENT_TOKEN.";

const COMMAND_VERBS = ["continue", "toggle-private"] as const;

export default function librarian(pi: ExtensionAPI): void {
  const config = readConfig();

  if (!config) {
    for (const verb of COMMAND_VERBS) {
      pi.registerCommand(verb, {
        description: `${verb} (Librarian not configured)`,
        handler: async (_args, ctx) => {
          ctx.ui.notify(CONFIG_HINT, "warning");
        },
      });
    }
    return;
  }

  const dataDir = resolveDataDir(process.env);
  void probeHealthz(process.env)
    .then((health) => {
      if (health.reachable) {
        writeServerPolicy(dataDir, { allowPrivateMode: health.allowPrivateMode });
      }
    })
    .catch(() => {
      // Fail-soft.
    });

  const mcp = createMcpClient({
    endpoint: config.endpoint,
    token: config.token,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  });

  registerLibrarianTools(pi, mcp);
  registerPrimerHook(pi, createPrimerSource({ endpoint: config.endpoint, token: config.token }));
  registerCaptureHook(pi, dataDir);
  registerCommands(pi);
}
