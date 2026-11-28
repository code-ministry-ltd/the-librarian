// Google Antigravity harness.
//
// Drives the `agy` CLI's native plugin subcommands — we never hand-edit
// Antigravity config files.
//
//   detect    `agy` on PATH AND `agy plugin list --json` contains `the-librarian`
//   install   `agy plugin install https://github.com/code-ministry-ltd/the-librarian/tree/main/integrations/antigravity`
//   uninstall `agy plugin uninstall the-librarian`
//   update    re-run install (idempotent; pulls the current version)
//
// The token plays no part here — MCP auth is configured via the plugin's
// declared variables and shell env — so nothing token-shaped is ever passed or logged.

import { run, which } from "../exec.js";
import type { HarnessConfig, HarnessModule } from "./types.js";

const CLI = "agy";
const PLUGIN_NAME = "the-librarian";
const PLUGIN_URL =
  "https://github.com/code-ministry-ltd/the-librarian/tree/main/integrations/antigravity";

function notFound(): Error {
  return new Error("Antigravity CLI not found on PATH (expected `agy`).");
}

interface AgyPluginEntry {
  name?: unknown;
  version?: unknown;
}

function parseInstalledPlugin(jsonOutput: string): { found: boolean; version?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonOutput);
  } catch {
    return { found: false };
  }
  if (!Array.isArray(parsed)) return { found: false };
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const entry = item as AgyPluginEntry;
    if (entry.name !== PLUGIN_NAME) continue;
    const version =
      typeof entry.version === "string" && entry.version.trim() ? entry.version.trim() : undefined;
    return version === undefined ? { found: true } : { found: true, version };
  }
  return { found: false };
}

export const antigravity: HarnessModule = {
  id: "antigravity",
  displayName: "Google Antigravity",

  async detect() {
    if (!(await which(CLI))) return { installed: false };
    const { stdout, code } = await run(CLI, ["plugin", "list", "--json"]);
    if (code !== 0) return { installed: false };
    const match = parseInstalledPlugin(stdout);
    if (!match.found) return { installed: false };
    return match.version === undefined
      ? { installed: true }
      : { installed: true, version: match.version };
  },

  async install(_cfg: HarnessConfig) {
    if (!(await which(CLI))) throw notFound();
    const res = await run(CLI, ["plugin", "install", PLUGIN_URL]);
    if (res.code !== 0) {
      throw new Error(`agy plugin install failed: ${oneLine(res.stderr || res.stdout)}`);
    }
    // Antigravity installs plugins declaring MCP variables in a disabled state so
    // placeholders are never sent unconfigured. Surface the next step clearly.
    process.stderr.write(
      "\nThe Antigravity plugin installs disabled until its MCP variables are filled in.\n" +
        "Open /plugin in Antigravity, enter LIBRARIAN_MCP_URL and LIBRARIAN_AGENT_TOKEN, " +
        "then enable the-librarian.\n" +
        "(Do not enable it before filling in those variables.)\n",
    );
  },

  async uninstall() {
    if (!(await which(CLI))) return;
    await run(CLI, ["plugin", "uninstall", PLUGIN_NAME]);
  },

  async update(cfg: HarnessConfig) {
    await this.install(cfg);
  },
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
