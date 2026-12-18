// Persistent client configuration (`~/.config/the-librarian/client.json`, 0600)
// and `.librarianignore` evaluation for `@the-librarian/cli`.
//
// client.json is the one settings file for every 2.x part on this machine: the CLI, the
// background server and every harness plugin read it (`loadSettings` in
// integrations/_shared/capture-helpers.mjs). `LIBRARIAN_CONFIG` names a different file; no
// other environment variable configures 2.x, because Librarian 1.x exports LIBRARIAN_MCP_URL,
// LIBRARIAN_AGENT_TOKEN, LIBRARIAN_DATA_DIR, LIBRARIAN_HOST and LIBRARIAN_PORT for itself.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type InstallMode = "local" | "remote" | "cloud";

export type HarnessId =
  "claude" | "codex" | "opencode" | "pi" | "hermes" | "antigravity" | "aeven" | "deepseek-harness";

export const ALL_HARNESSES: readonly HarnessId[] = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "hermes",
  "antigravity",
  "aeven",
  "deepseek-harness",
];

export interface ClientConfig {
  readonly version: 2;
  readonly mode: InstallMode;
  readonly mcpUrl: string;
  readonly token: string;
  readonly machine: string;
  readonly dataDir?: string | undefined;
  readonly bindHost?: string | undefined;
  readonly bindPort?: number | undefined;
  /** `false` turns off automatic capture on this machine (every harness). */
  readonly autoSave?: boolean | undefined;
  /** `false` refuses in-conversation private mode on this machine (every harness). */
  readonly allowPrivateMode?: boolean | undefined;
  readonly wiredHarnesses: readonly HarnessId[];
  /** First upgrade from an installation without explicit privacy history. */
  readonly liveCaptureSince?: number | undefined;
  readonly updatedAt: string;
}

export function resolveHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

function defaultConfigDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return path.join(xdg, "the-librarian");
  return path.join(resolveHome(env), ".config", "the-librarian");
}

export function defaultDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const xdgData = env.XDG_DATA_HOME?.trim();
  if (xdgData) return path.join(xdgData, "the-librarian");
  return path.join(resolveHome(env), ".local", "share", "the-librarian");
}

export function clientConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = env.LIBRARIAN_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(defaultConfigDir(env), "client.json");
}

export function resolveMachine(override?: string): string {
  const explicit = override?.trim();
  if (explicit) return explicit.slice(0, 120);
  try {
    return os.hostname().trim().slice(0, 120) || "unknown";
  } catch {
    return "unknown";
  }
}

export function deriveServerOrigin(mcpUrl: string): string | null {
  try {
    const parsed = new URL(mcpUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function normalizeMcpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname === "/" || parsed.pathname === "") {
      return `${parsed.origin}/mcp`;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function readClientConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClientConfig | null {
  const file = clientConfigPath(env);
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.mcpUrl !== "string" ||
      typeof parsed.token !== "string" ||
      !parsed.mcpUrl ||
      !parsed.token
    ) {
      return null;
    }
    const modeRaw = parsed.mode;
    const mode: InstallMode =
      modeRaw === "local" || modeRaw === "remote" || modeRaw === "cloud" ? modeRaw : "local";
    const wired = Array.isArray(parsed.wiredHarnesses)
      ? parsed.wiredHarnesses.filter((h): h is HarnessId => ALL_HARNESSES.includes(h as HarnessId))
      : [];
    const bindPort =
      typeof parsed.bindPort === "number" &&
      Number.isInteger(parsed.bindPort) &&
      parsed.bindPort > 0 &&
      parsed.bindPort <= 65535
        ? parsed.bindPort
        : undefined;
    return {
      version: 2,
      mode,
      mcpUrl: parsed.mcpUrl,
      token: parsed.token,
      machine:
        typeof parsed.machine === "string" && parsed.machine ? parsed.machine : resolveMachine(),
      ...(typeof parsed.dataDir === "string" && parsed.dataDir ? { dataDir: parsed.dataDir } : {}),
      ...(typeof parsed.bindHost === "string" && parsed.bindHost
        ? { bindHost: parsed.bindHost }
        : {}),
      ...(bindPort !== undefined ? { bindPort } : {}),
      ...(parsed.autoSave === false ? { autoSave: false } : {}),
      ...(parsed.allowPrivateMode === false ? { allowPrivateMode: false } : {}),
      wiredHarnesses: wired,
      ...(typeof parsed.liveCaptureSince === "number"
        ? { liveCaptureSince: parsed.liveCaptureSince }
        : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

/** The opt-outs a machine has turned on, in client.json or (once, at install) in the shell. */
interface OptOuts {
  autoSave?: false;
  allowPrivateMode?: false;
}

/**
 * Carry the privacy opt-outs forward. A `false` already in client.json is kept, and so is
 * `LIBRARIAN_AUTO_SAVE=false` / `LIBRARIAN_ALLOW_PRIVATE_MODE=false` exported in the shell that
 * runs install or update (1.x honoured them, and the 2.x beta once did): they are copied into
 * client.json, because no 2.x plugin reads environment variables. Only ever turns things off.
 */
export function carryOptOuts(
  previous: Pick<ClientConfig, "autoSave" | "allowPrivateMode"> | null | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { optOuts: OptOuts; fromShell: string[] } {
  const isFalse = (v: string | undefined) => v?.trim().toLowerCase() === "false";
  const optOuts: OptOuts = {};
  const fromShell: string[] = [];
  if (previous?.autoSave === false) optOuts.autoSave = false;
  else if (isFalse(env.LIBRARIAN_AUTO_SAVE)) {
    optOuts.autoSave = false;
    fromShell.push("LIBRARIAN_AUTO_SAVE=false → autoSave: false");
  }
  if (previous?.allowPrivateMode === false) optOuts.allowPrivateMode = false;
  else if (isFalse(env.LIBRARIAN_ALLOW_PRIVATE_MODE)) {
    optOuts.allowPrivateMode = false;
    fromShell.push("LIBRARIAN_ALLOW_PRIVATE_MODE=false → allowPrivateMode: false");
  }
  return { optOuts, fromShell };
}

export function writeClientConfig(
  config: ClientConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const file = clientConfigPath(env);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Tighten our own folder only: LIBRARIAN_CONFIG may point into a shared one such as $HOME.
  if (!env.LIBRARIAN_CONFIG?.trim()) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best effort on platforms that ignore chmod.
    }
  }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, file);
  return file;
}

const ENV_SNIPPET_HEADER = "# Generated by @the-librarian/cli v2";

/**
 * Remove the `env.sh` that pre-release 2.x builds wrote next to client.json. Nothing reads it
 * any more, and it holds the token. Only our own generated file is removed.
 */
export function removeLegacyEnvSnippet(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const file = path.join(path.dirname(clientConfigPath(env)), "env.sh");
  try {
    if (fs.readFileSync(file, "utf8").startsWith(ENV_SNIPPET_HEADER)) fs.rmSync(file);
  } catch {
    // Absent or unreadable: nothing to remove.
  }
}

// ---------------------------------------------------------------------------
// `.librarianignore` evaluation (mirrors integrations/_shared/capture-helpers.mjs)
// ---------------------------------------------------------------------------

function globToRegExp(pattern: string, allowSubdirPrefix = false): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${escaped}${allowSubdirPrefix ? "(?:/.*)?" : ""}$`, "i");
}

function matchIgnoreRules(
  rules: readonly string[],
  targetPath: string,
  projectName: string | null,
): boolean {
  const normPath = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normPath ? normPath.split("/").filter(Boolean) : [];
  let ignored = false;
  for (const raw of rules) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const body = (negated ? trimmed.slice(1) : trimmed)
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (!body) continue;
    let matched: boolean;
    if (body === "*" || body === "**" || body === ".") {
      matched = true;
    } else if (!normPath) {
      matched = false;
    } else if (body.includes("/")) {
      const rx = globToRegExp(body.startsWith("/") ? body : `**/${body}`, true);
      matched = rx.test(normPath) || globToRegExp(body, true).test(normPath);
    } else {
      const rx = globToRegExp(body);
      matched =
        (projectName ? rx.test(projectName) : false) || segments.some((seg) => rx.test(seg));
    }
    if (matched) ignored = !negated;
  }
  return ignored;
}

function findGitRoot(cwd: string): string | null {
  let cur = path.resolve(cwd);
  for (let i = 0; i < 16; i++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function deriveProject(cwd: string | undefined | null): string | null {
  if (!cwd || !cwd.trim()) return null;
  try {
    const resolved = path.resolve(cwd.trim());
    const root = findGitRoot(resolved);
    const label = path
      .basename(root || resolved)
      .trim()
      .slice(0, 200);
    return label || null;
  } catch {
    return null;
  }
}

export function isProjectIgnored(
  cwd: string | undefined | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  try {
    const home = path.resolve(resolveHome(env));
    const homeIgnore = path.join(home, ".librarianignore");
    const globalIgnore = path.join(defaultConfigDir(env), "ignore");

    const allRules: string[] = [];
    for (const f of [globalIgnore, homeIgnore]) {
      try {
        allRules.push(...fs.readFileSync(f, "utf8").split(/\r?\n/));
      } catch {
        // Absent global ignore file.
      }
    }

    // Even when `cwd` is absent (e.g. Antigravity), still honour global wildcard opt-outs (`*`, `**`, `.`).
    if (!cwd || !cwd.trim()) {
      return allRules.length > 0 ? matchIgnoreRules(allRules, "", null) : false;
    }

    const resolved = path.resolve(cwd.trim());
    const projectName = deriveProject(resolved);
    const stopDir = findGitRoot(resolved) || resolved;
    const chain: string[] = [];
    let cur = resolved;
    for (let i = 0; i < 16; i++) {
      chain.push(cur);
      if (cur === stopDir) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    chain.reverse();
    for (const dir of chain) {
      const candidate = path.join(dir, ".librarianignore");
      if (path.resolve(candidate) === path.resolve(homeIgnore)) continue;
      try {
        const lines = fs.readFileSync(candidate, "utf8").split(/\r?\n/);
        const nonComment = lines.filter((l) => l.trim() && !l.trim().startsWith("#"));
        if (nonComment.length === 0) return true;
        allRules.push(...lines);
      } catch {
        // Absent local ignore file.
      }
    }

    if (allRules.length === 0) return false;
    return matchIgnoreRules(allRules, resolved, projectName);
  } catch {
    return false;
  }
}
