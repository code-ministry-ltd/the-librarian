// Configuration for the Pi ↔ Librarian integration.
//
// The extension stays DORMANT unless The Librarian's `client.json` (written by
// `librarian install`; `LIBRARIAN_CONFIG` names another file) holds a server URL and
// token. It never reads LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN: Librarian 1.x
// exports those for its own server, so trusting them would send 2.x traffic there on a
// machine running both.

import { loadSettings, type LibrarianSettings } from "./capture-helpers.mjs";

interface LibrarianConfig {
  endpoint: string;
  token: string;
  settings: LibrarianSettings;
}

/**
 * Read this machine's settings. Returns null when no server is configured — the caller
 * treats that as "extension dormant".
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): LibrarianConfig | null {
  const settings = loadSettings(env);
  if (!settings.configured) return null;
  return { endpoint: settings.mcpUrl, token: settings.token, settings };
}
