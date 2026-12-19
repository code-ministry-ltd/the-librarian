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
//   - Session privacy via user_bash.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCaptureHook, resolveDataDir } from "./capture.js";
import {
  applyLocalPolicy,
  togglePrivacy,
  privacyConfirmation,
  privateModeRefusal,
  readServerPolicy,
  refreshShelfPolicy,
  withPolicyBanner,
} from "./capture-helpers.mjs";

import { readConfig } from "./config.js";
import { createMcpClient } from "./mcp-client.js";
import { createPrimerSource, registerPrimerHook } from "./primer.js";
import { registerLibrarianTools } from "./tools.js";

export default function librarian(pi: ExtensionAPI): void {
  const config = readConfig();

  if (!config) return;
  const dataDir = resolveDataDir(process.env);
  // Shelf policy (org admins can disable private mode) — read once per session, fail-soft
  // to the last cached policy.
  const policyReady = refreshShelfPolicy(config.settings, dataDir).catch(() =>
    applyLocalPolicy(config.settings, readServerPolicy(dataDir)),
  );

  const mcp = createMcpClient({ endpoint: config.endpoint, token: config.token });

  registerLibrarianTools(pi, mcp);
  const getPrimer = createPrimerSource({ endpoint: config.endpoint, token: config.token });
  registerPrimerHook(pi, async () => withPolicyBanner(await getPrimer(), await policyReady));
  registerCaptureHook(pi, dataDir, config.settings);
  pi.on("user_bash", async (event, ctx) => {
    if (event.command.trim() !== "librarian private") return;
    const result = (output: string, exitCode = 1) => ({
      result: { output, exitCode, cancelled: false, truncated: false },
    });
    try {
      await policyReady;
      const policy = applyLocalPolicy(config.settings, readServerPolicy(dataDir));
      if (!policy.allowPrivateMode) return result(privateModeRefusal(policy));
      return result(
        privacyConfirmation(togglePrivacy(process.env, "pi", ctx.sessionManager.getSessionId())),
        0,
      );
    } catch {
      return result("The Librarian could not change privacy for this session.");
    }
  });
}
