// Google Antigravity harness.
//
// Supports BOTH the `agy` CLI and Antigravity Desktop (which has no `agy` on PATH):
//
//   detect    `agy plugin list --json` contains `the-librarian`, OR
//             `~/.gemini/config/plugins/the-librarian/plugin.json` exists
//   install   if `agy` is on PATH: `agy plugin install <repo-url>`
//             else (Desktop fallback): fetch `integrations/antigravity` from the
//             pinned release tarball into `~/.gemini/config/plugins/the-librarian`
//   uninstall `agy plugin uninstall the-librarian` (if `agy` on PATH) AND remove
//             `~/.gemini/config/plugins/the-librarian` if present
//   update    re-run install (idempotent; pulls the current version)
//
// The token plays no part here — MCP auth is configured via the plugin's
// declared variables and shell env — so nothing token-shaped is ever passed or logged.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractAdapterSubtree } from "../archive.js";
import { run, which } from "../exec.js";
import { antigravityPluginDir } from "../paths.js";
import { cliVersion } from "../version.js";
import type { HarnessConfig, HarnessModule } from "./types.js";

const CLI = "agy";
const PLUGIN_NAME = "the-librarian";
const PLUGIN_URL =
  "https://github.com/code-ministry-ltd/the-librarian/tree/main/integrations/antigravity";

export const ANTIGRAVITY_PINNED_REF = `v${cliVersion()}`;

export type AntigravityPluginFetcher = (ref: string) => Promise<string>;

const defaultPluginFetcher: AntigravityPluginFetcher = async (ref) => {
  const url = `https://codeload.github.com/code-ministry-ltd/the-librarian/tar.gz/refs/tags/${ref}`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-antigravity-fetch-"));
  const tarball = path.join(work, "src.tar.gz");
  const res = await fetch(url, { redirect: "error" });
  if (!res.ok) {
    throw new Error(`Failed to fetch Antigravity plugin (${ref}): HTTP ${res.status}`);
  }
  fs.writeFileSync(tarball, Buffer.from(await res.arrayBuffer()));
  try {
    return await extractAdapterSubtree(tarball, work, "integrations/antigravity");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to extract Antigravity plugin: ${msg}`);
  }
};

let pluginFetcher: AntigravityPluginFetcher = defaultPluginFetcher;

/** Override the Desktop-fallback plugin fetcher (tests inject a local fixture). */
export function setAntigravityPluginFetcher(next: AntigravityPluginFetcher): void {
  pluginFetcher = next;
}

/** Restore the default (network) plugin fetcher (tests). */
export function resetAntigravityPluginFetcher(): void {
  pluginFetcher = defaultPluginFetcher;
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

function detectDesktopPlugin(): { found: boolean; version?: string } {
  const manifestPath = path.join(antigravityPluginDir(), "plugin.json");
  if (!fs.existsSync(manifestPath)) return { found: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as AgyPluginEntry;
    const version =
      typeof parsed.version === "string" && parsed.version.trim()
        ? parsed.version.trim()
        : undefined;
    return version === undefined ? { found: true } : { found: true, version };
  } catch {
    return { found: false };
  }
}

function copyDir(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

export const antigravity: HarnessModule = {
  id: "antigravity",
  displayName: "Google Antigravity",

  async detect() {
    if (await which(CLI)) {
      const { stdout, code } = await run(CLI, ["plugin", "list", "--json"]);
      if (code === 0) {
        const match = parseInstalledPlugin(stdout);
        if (match.found) {
          return match.version === undefined
            ? { installed: true }
            : { installed: true, version: match.version };
        }
      }
    }
    const desktop = detectDesktopPlugin();
    if (!desktop.found) return { installed: false };
    return desktop.version === undefined
      ? { installed: true }
      : { installed: true, version: desktop.version };
  },

  async install(_cfg: HarnessConfig) {
    if (await which(CLI)) {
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
      return;
    }

    // Desktop-only fallback (no `agy` on PATH): install into ~/.gemini/config/plugins/the-librarian
    // where Antigravity Desktop discovers global plugins automatically.
    const fetchedDir = await pluginFetcher(ANTIGRAVITY_PINNED_REF);
    const targetDir = antigravityPluginDir();
    copyDir(fetchedDir, targetDir);
    process.stderr.write(
      `\nInstalled Antigravity Desktop plugin to ${targetDir}.\n` +
        "Open Skills & Customizations in Antigravity Desktop, select The Librarian, " +
        "and fill in LIBRARIAN_MCP_URL and LIBRARIAN_AGENT_TOKEN.\n",
    );
  },

  async uninstall() {
    if (await which(CLI)) {
      await run(CLI, ["plugin", "uninstall", PLUGIN_NAME]);
    }
    const targetDir = antigravityPluginDir();
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  },

  async update(cfg: HarnessConfig) {
    await this.install(cfg);
  },
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
