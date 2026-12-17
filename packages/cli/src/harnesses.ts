// Detection and v2.0 auto-wiring for all 8 supported agent harnesses:
// Claude Code, Codex, OpenCode, Pi, Hermes, Antigravity, Aeven, DeepSeek Harness.
//
// Invariants (AGENTS.md §2, §6):
// - Zero `/journal.md` hooks and zero `/handoff` or `/takeover` slash commands.
// - Bearer tokens go in `Authorization` headers or 0600 config files, never URLs.
// - No environment variables: every 2.x plugin reads client.json (see client-config.ts).
// - Fail closed when an existing JSON config cannot be parsed (never clobber user config!).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_HARNESSES, clientConfigPath, resolveHome, type HarnessId } from "./client-config.js";
import { CLI_PACKAGE, CORDIS_PLUGIN_PACKAGE, IS_PRERELEASE } from "./usage.js";

const CONTINUE_MD = [
  "---",
  'description: "Pick up a recent session from this or another harness via read_session(mode=resume)"',
  "---",
  "",
  'Call `list_sessions` with `limit: 10` and `sort: "newest"` (or filter by the user\'s hint), present a numbered list with title/summary, harness, project, machine, date, and turn count — never auto-select unless unambiguous — then call `read_session` with `{ "reads": [{ "session_id": "<chosen>", "mode": "resume" }] }` and summarize where the work left off.',
  "",
].join("\n");

const TOGGLE_PRIVATE_MD = [
  "---",
  'description: "Toggle in-conversation Librarian private mode (client-side stripping)"',
  "---",
  "",
  "Toggle in-conversation private mode. Scan for the most recent `[librarian:private=on|off]` marker and emit the inverse.",
  "",
  "- If currently ON, emit: `Private mode is OFF. [librarian:private=off] — normal automatic transcript capture resumed forward-only.`",
  "- If currently OFF or unset, emit: `Private mode is ON. [librarian:private=on] — capture hooks strip all prose, tool calls, project names, and real session IDs client-side before upload (anonymous token counts continue unless an organisation admin disables private mode). Read-only search tools remain available; search queries reach server request logs.`",
  "",
].join("\n");

interface HarnessWireTarget {
  readonly mcpUrl: string;
  readonly token: string;
  readonly machine: string;
}

export interface HarnessWireOutcome {
  readonly harness: HarnessId;
  readonly wired: boolean;
  readonly files: readonly string[];
  readonly note: string;
}

function readExistingJsonObject(
  filePath: string,
):
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  if (!fs.existsSync(filePath)) return { ok: true, data: {} };
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return { ok: true, data: {} };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        reason: `${filePath} does not contain a JSON object; refusing to overwrite.`,
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      reason: `Could not parse ${filePath} (${err instanceof Error ? err.message : "invalid JSON"}); left untouched to avoid clobbering existing settings.`,
    };
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

function upsertCodexToml(existing: string, target: HarnessWireTarget): string {
  const lines = existing.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let inFeatures = false;
  let sawFeatures = false;
  let sawCodexHooks = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      if (inFeatures && !sawCodexHooks) {
        kept.push("codex_hooks = true");
        sawCodexHooks = true;
      }
      skipping =
        trimmed === "[mcp_servers.librarian]" || trimmed.startsWith("[mcp_servers.librarian.");
      inFeatures = trimmed === "[features]";
      if (inFeatures) sawFeatures = true;
    }
    if (!skipping) {
      if (inFeatures && /^codex_hooks\s*=/.test(trimmed)) {
        kept.push("codex_hooks = true");
        sawCodexHooks = true;
      } else {
        kept.push(line);
      }
    }
  }
  if (inFeatures && !sawCodexHooks) {
    kept.push("codex_hooks = true");
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();

  const additions: string[] = [];
  if (!sawFeatures) {
    additions.push("[features]", "codex_hooks = true", "");
  }
  additions.push(
    "[mcp_servers.librarian]",
    `url = ${JSON.stringify(target.mcpUrl)}`,
    "",
    "[mcp_servers.librarian.http_headers]",
    `Authorization = ${JSON.stringify(`Bearer ${target.token}`)}`,
    'X-Librarian-Harness = "codex"',
  );
  return `${[...kept, ...(kept.length > 0 ? [""] : []), ...additions].join("\n")}\n`;
}

export function detectInstalledHarnesses(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HarnessId[] {
  const home = resolveHome(env);
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");

  const checks: ReadonlyArray<readonly [HarnessId, readonly string[]]> = [
    ["claude", [path.join(home, ".claude"), path.join(home, ".claude.json")]],
    ["codex", [path.join(home, ".codex")]],
    ["opencode", [path.join(xdgConfig, "opencode")]],
    ["pi", [path.join(home, ".pi")]],
    ["hermes", [hermesHome]],
    [
      "antigravity",
      [path.join(home, ".gemini", "antigravity-cli"), path.join(home, ".gemini", "antigravity")],
    ],
    ["aeven", [env.AVN_HOME?.trim() || path.join(home, ".aeven")]],
    ["deepseek-harness", [env.DSH_HOME?.trim() || path.join(home, ".dsh")]],
  ];

  const found: HarnessId[] = [];
  for (const [id, paths] of checks) {
    if (paths.some((p) => fs.existsSync(p))) {
      found.push(id);
    }
  }
  return found;
}

type ParseHarnessListResult =
  | { readonly ok: true; readonly harnesses: HarnessId[] | null }
  | { readonly ok: false; readonly invalid: readonly string[] };

export function parseHarnessList(raw: string | undefined): ParseHarnessListResult {
  if (!raw) return { ok: true, harnesses: null };
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return { ok: true, harnesses: null };
  const valid: HarnessId[] = [];
  const invalid: string[] = [];
  for (const p of parts) {
    if (ALL_HARNESSES.includes(p as HarnessId)) {
      if (!valid.includes(p as HarnessId)) valid.push(p as HarnessId);
    } else {
      invalid.push(p);
    }
  }
  if (invalid.length > 0) {
    return { ok: false, invalid };
  }
  return { ok: true, harnesses: valid };
}

// ---------------------------------------------------------------------------
// Claude Code capture hooks (wired directly, without the plugin marketplace)
// ---------------------------------------------------------------------------

/**
 * The Claude Code hook scripts: `dist/claude-hooks` in the published package (copied there at
 * build time), or the repo's `integrations/claude/scripts` when running from source.
 */
function bundledHooksDir(name: "codex" | "claude" | "antigravity" | "opencode"): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const packaged = path.join(here, name + "-hooks");
  return path.basename(here) === "dist"
    ? packaged
    : path.resolve(
        here,
        "../../../integrations",
        name,
        name === "antigravity" ? "" : name === "opencode" ? "plugin" : "scripts",
      );
}

const COMMAND_HOOK_EVENTS: readonly {
  readonly event: string;
  readonly script: string;
  readonly timeout: number;
}[] = [
  { event: "SessionStart", script: "on-session-start.mjs", timeout: 10 },
  { event: "UserPromptSubmit", script: "on-stop.mjs", timeout: 15 },
  { event: "Stop", script: "on-stop.mjs", timeout: 30 },
  { event: "SessionEnd", script: "on-stop.mjs", timeout: 30 },
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 2.x's own cursor folder for Claude Code capture (never 1.x's `~/.librarian`). */
function claudeStateDir(env: Readonly<Record<string, string | undefined>>): string {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const base = xdgState || path.join(resolveHome(env), ".local", "state");
  return path.join(base, "the-librarian", "claude");
}

/**
 * Merge our capture/primer hooks into Claude Code's user settings object. Entries we wrote before
 * are replaced; everything else (the user's own hooks, other plugins' settings) is kept as is.
 */
function mergeCommandHooks(
  settings: Record<string, unknown>,
  hooksDir: string,
  configFile: string,
  stateDir: string,
  codex = false,
): Record<string, unknown> {
  const hooks =
    settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
      ? { ...(settings.hooks as Record<string, unknown>) }
      : {};
  for (const { event, script, timeout } of COMMAND_HOOK_EVENTS) {
    const existing = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    const kept = existing.flatMap((entry) => {
      const group = entry as { hooks?: unknown } | null;
      if (!Array.isArray(group?.hooks)) return [entry];
      const rest = group.hooks.filter((h) => {
        const command = (h as { command?: unknown } | null)?.command;
        return (
          typeof command !== "string" || !command.includes(shellQuote(path.join(hooksDir, script)))
        );
      });
      if (rest.length === group.hooks.length) return [entry];
      return rest.length ? [{ ...group, hooks: rest }] : [];
    });
    const command = codex
      ? "LIBRARIAN_CONFIG=" +
        shellQuote(configFile) +
        " node " +
        shellQuote(path.join(hooksDir, script))
      : [
          "node",
          shellQuote(path.join(hooksDir, script)),
          "--client-config",
          shellQuote(configFile),
          "--state-dir",
          shellQuote(stateDir),
        ].join(" ");
    hooks[event] = [...kept, { hooks: [{ type: "command", command, timeout }] }];
  }
  return { ...settings, hooks };
}

/** Install the capture/primer hooks; returns a reason when they could not be installed. */
function wireCommandHooks(
  env: Readonly<Record<string, string | undefined>>,
  settingsJson: string,
  configDir: string,
  hooksDir: string,
  codex = false,
): string | null {
  const settings = readExistingJsonObject(settingsJson);
  if (!settings.ok) return settings.reason;
  const existing = settings.data.hooks;
  if (existing !== undefined) {
    if (!existing || typeof existing !== "object" || Array.isArray(existing))
      return "Invalid hooks configuration. No hooks changed.";
    for (const { event } of COMMAND_HOOK_EVENTS) {
      const group = (existing as Record<string, unknown>)[event];
      if (group !== undefined && !Array.isArray(group))
        return "Invalid hook list. No hooks changed.";
    }
  }
  const bundledHooks = bundledHooksDir(codex ? "codex" : "claude");
  if (!fs.existsSync(path.join(bundledHooks, "on-stop.mjs"))) {
    return `the capture scripts are missing from this install (${bundledHooks}); reinstall ${CLI_PACKAGE}.`;
  }
  // A fixed copy outside the npx cache, which can be cleared at any time.
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const staging = `${hooksDir}.tmp-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.cpSync(bundledHooks, staging, { recursive: true });
  const backup = hooksDir + ".previous-" + process.pid;
  const replace = fs.existsSync(hooksDir);
  if (replace) fs.renameSync(hooksDir, backup);
  try {
    fs.renameSync(staging, hooksDir);
  } catch (error) {
    if (replace) fs.renameSync(backup, hooksDir);
    throw error;
  }
  if (replace) fs.rmSync(backup, { recursive: true, force: true });
  writeJsonAtomic(
    settingsJson,
    mergeCommandHooks(settings.data, hooksDir, clientConfigPath(env), claudeStateDir(env), codex),
    0o600,
  );
  return null;
}

// Betas are on npm `next`; npm `latest` is the 1.x extension until the full cutover.
const PI_EXTENSION_SOURCE = `npm:@the-librarian/pi-extension${IS_PRERELEASE ? "@next" : ""}`;
const PI_EXTENSION_SOURCE_RE = /^npm:@the-librarian\/pi-extension(@.*)?$/;

/** The `/mcp` URL saved by `hermes memory setup` (non-secret), or null. */
function readHermesEndpoint(hermesHome: string): string | null {
  for (const file of [
    path.join(hermesHome, "librarian", "config.json"),
    path.join(hermesHome, "librarian-plugin", "config.json"),
  ]) {
    try {
      const endpoint = (JSON.parse(fs.readFileSync(file, "utf8")) as { endpoint?: unknown })
        .endpoint;
      return typeof endpoint === "string" && endpoint.trim() ? endpoint.trim() : null;
    } catch {
      // Absent or unreadable: try the next location.
    }
  }
  return null;
}

export function wireHarness(
  harness: HarnessId,
  target: HarnessWireTarget,
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly dryRun?: boolean | undefined;
  } = {},
): HarnessWireOutcome {
  const env = opts.env ?? process.env;
  const home = resolveHome(env);
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  const dry = Boolean(opts.dryRun);

  if (harness === "claude") {
    const claudeJson = path.join(home, ".claude.json");
    const settingsJson = path.join(home, ".claude", "settings.json");
    const cmdDir = path.join(home, ".claude", "commands");
    const configDir = path.dirname(clientConfigPath(env));
    const hooksDir = path.join(configDir, "claude-hooks");
    const files = [
      claudeJson,
      settingsJson,
      hooksDir,
      path.join(cmdDir, "continue.md"),
      path.join(cmdDir, "toggle-private.md"),
    ];
    if (!dry) {
      const existing = readExistingJsonObject(claudeJson);
      if (!existing.ok) return { harness, wired: false, files: [], note: existing.reason };
      const cfg = existing.data;
      const mcpServers =
        cfg.mcpServers && typeof cfg.mcpServers === "object" && !Array.isArray(cfg.mcpServers)
          ? { ...(cfg.mcpServers as Record<string, unknown>) }
          : {};
      mcpServers.librarian = {
        type: "http",
        url: target.mcpUrl,
        headers: {
          Authorization: `Bearer ${target.token}`,
          "X-Librarian-Harness": "claude",
        },
      };
      writeJsonAtomic(claudeJson, { ...cfg, mcpServers }, 0o600);
      fs.mkdirSync(cmdDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cmdDir, "continue.md"), CONTINUE_MD, "utf8");
      fs.writeFileSync(path.join(cmdDir, "toggle-private.md"), TOGGLE_PRIVATE_MD, "utf8");
      for (const stale of ["handoff.md", "takeover.md"]) {
        try {
          fs.unlinkSync(path.join(cmdDir, stale));
        } catch {
          // Not present.
        }
      }
      // Search and commands are wired; capture needs the hooks too, which must never clobber an
      // unreadable settings.json or point at scripts that aren't there.
      const hooksProblem = wireCommandHooks(env, settingsJson, configDir, hooksDir);
      if (hooksProblem) {
        return {
          harness,
          wired: true,
          files: files.filter((f) => f !== settingsJson && f !== hooksDir),
          note: `Wired Claude Code Streamable HTTP MCP and /continue & /toggle-private commands, but NOT capture: ${hooksProblem}`,
        };
      }
    }
    return {
      harness,
      wired: true,
      files,
      note: dry
        ? "[dry-run] Would wire Claude Code MCP server, capture + primer hooks, and /continue + /toggle-private commands."
        : "Wired Claude Code Streamable HTTP MCP, capture + primer hooks (~/.claude/settings.json) and /continue & /toggle-private commands.",
    };
  }

  if (harness === "codex") {
    const hookFile = path.join(home, ".codex", "hooks.json");
    const configDir = path.dirname(clientConfigPath(env));
    const hookDir = path.join(configDir, "codex-hooks");
    const tomlPath = path.join(home, ".codex", "config.toml");
    if (!dry) {
      const problem = wireCommandHooks(env, hookFile, configDir, hookDir, true);
      if (problem) return { harness, wired: false, files: [], note: problem };
      let existing = "";
      try {
        existing = fs.readFileSync(tomlPath, "utf8");
      } catch {
        // Fresh Codex config.
      }
      fs.mkdirSync(path.dirname(tomlPath), { recursive: true, mode: 0o700 });
      const tmp = `${tomlPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, upsertCodexToml(existing, target), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, tomlPath);
    }
    return {
      harness,
      wired: true,
      files: [tomlPath, hookFile, hookDir],
      note: dry
        ? "[dry-run] Would install capture and update ~/.codex/config.toml [features] codex_hooks + [mcp_servers.librarian]."
        : "Wired Codex MCP and capture in ~/.codex/hooks.json. Restart Codex and review hook trust prompts.",
    };
  }

  if (harness === "opencode") {
    const pluginDir = path.join(xdgConfig, "opencode", "plugins");
    const entry = path.join(pluginDir, "librarian-capture.ts");
    const ocFile = path.join(xdgConfig, "opencode", "opencode.json");
    const cmdDir = path.join(xdgConfig, "opencode", "commands");
    const files = [
      ocFile,
      entry,
      path.join(cmdDir, "continue.md"),
      path.join(cmdDir, "toggle-private.md"),
    ];
    if (!dry) {
      const existing = readExistingJsonObject(ocFile);
      if (!existing.ok) return { harness, wired: false, files: [], note: existing.reason };
      const cfg = existing.data;
      const mcp =
        cfg.mcp && typeof cfg.mcp === "object" && !Array.isArray(cfg.mcp)
          ? { ...(cfg.mcp as Record<string, unknown>) }
          : {};
      mcp.librarian = {
        type: "remote",
        url: target.mcpUrl,
        headers: {
          Authorization: `Bearer ${target.token}`,
          "X-Librarian-Harness": "opencode",
        },
      };
      const bundle = bundledHooksDir("opencode");
      const wrapper = 'export { default } from "../librarian-capture/librarian-capture.ts";\n';
      if (fs.existsSync(entry) && fs.readFileSync(entry, "utf8") !== wrapper)
        return {
          harness,
          wired: false,
          files: [],
          note: "Existing OpenCode capture plugin left in place. Remove the manual plugin and reinstall.",
        };
      fs.cpSync(bundle, path.join(xdgConfig, "opencode", "librarian-capture"), { recursive: true });
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(entry, wrapper);
      writeJsonAtomic(ocFile, { ...cfg, mcp }, 0o600);
      fs.mkdirSync(cmdDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(cmdDir, "continue.md"), CONTINUE_MD, "utf8");
      fs.writeFileSync(path.join(cmdDir, "toggle-private.md"), TOGGLE_PRIVATE_MD, "utf8");
    }
    return {
      harness,
      wired: true,
      files,
      note: dry
        ? "[dry-run] Would install capture and update OpenCode opencode.json MCP entry and v2 slash commands."
        : "Wired OpenCode capture, remote MCP + /continue & /toggle-private commands.",
    };
  }

  if (harness === "hermes") {
    // The Hermes provider falls back to client.json itself, so there is nothing to write into Hermes.
    // Settings saved with `hermes memory setup` win, so say when they name another server.
    const hermesEndpoint = readHermesEndpoint(
      env.HERMES_HOME?.trim() || path.join(home, ".hermes"),
    );
    const elsewhere =
      hermesEndpoint && hermesEndpoint !== target.mcpUrl
        ? ` Hermes already has ${hermesEndpoint} saved, which wins: change it in \`hermes memory setup\` to use this server.`
        : "";
    return {
      harness,
      wired: true,
      files: [],
      note: `Hermes's Librarian memory provider uses ${clientConfigPath(env)} unless a URL and token are saved in \`hermes memory setup\` (those win); choose "librarian" there if it isn't your provider yet.${elsewhere}`,
    };
  }

  if (harness === "antigravity") {
    const agDir = fs.existsSync(path.join(home, ".gemini", "antigravity-cli"))
      ? path.join(home, ".gemini", "antigravity-cli")
      : path.join(home, ".gemini", "antigravity");
    const plugin = path.join(home, ".gemini", "config", "plugins", "librarian-capture");
    const mcpFile = path.join(agDir, "mcp_config.json");
    const workflowDir = path.join(agDir, "global_workflows");
    const files = [
      mcpFile,
      plugin,
      path.join(workflowDir, "continue.md"),
      path.join(workflowDir, "toggle-private.md"),
    ];
    if (!dry) {
      const existing = readExistingJsonObject(mcpFile);
      if (!existing.ok) return { harness, wired: false, files: [], note: existing.reason };
      const cfg = existing.data;
      const mcpServers =
        cfg.mcpServers && typeof cfg.mcpServers === "object" && !Array.isArray(cfg.mcpServers)
          ? { ...(cfg.mcpServers as Record<string, unknown>) }
          : {};
      mcpServers.librarian = {
        serverUrl: target.mcpUrl,
        headers: {
          Authorization: `Bearer ${target.token}`,
          "X-Librarian-Harness": "antigravity",
        },
      };
      const bundle = bundledHooksDir("antigravity");
      const hooksFile = path.join(plugin, "hooks.json");
      const previous = readExistingJsonObject(hooksFile);
      if (!previous.ok) return { harness, wired: false, files: [], note: previous.reason };
      const managed = JSON.parse(fs.readFileSync(path.join(bundle, "hooks.json"), "utf8")) as {
        librarian: Record<string, { command: string }[]>;
      };
      const existingHooks = previous.data.librarian ?? {};
      if (typeof existingHooks !== "object" || Array.isArray(existingHooks))
        return { harness, wired: false, files: [], note: "Invalid Antigravity hooks." };
      const merged: Record<string, unknown> = { ...existingHooks };
      for (const [event, commands] of Object.entries(managed.librarian)) {
        const before = merged[event] ?? [];
        if (!Array.isArray(before))
          return { harness, wired: false, files: [], note: "Invalid Antigravity hook list." };
        merged[event] = [
          ...before.filter(
            (v: unknown) =>
              !commands.some((c) => c.command === (v as { command?: unknown } | null)?.command),
          ),
          ...commands,
        ];
      }
      fs.cpSync(bundle, plugin, {
        recursive: true,
        filter: (p) => !["hooks.json", "mcp_config.json"].includes(path.basename(p)),
      });
      writeJsonAtomic(hooksFile, { ...previous.data, librarian: merged });
      const manifest = path.join(plugin, "plugin.json");
      const meta = readExistingJsonObject(manifest);
      if (!meta.ok) return { harness, wired: false, files: [], note: meta.reason };
      writeJsonAtomic(manifest, { ...meta.data, name: "librarian-capture" });
      writeJsonAtomic(mcpFile, { ...cfg, mcpServers }, 0o600);
      fs.mkdirSync(workflowDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(workflowDir, "continue.md"), CONTINUE_MD, "utf8");
      fs.writeFileSync(path.join(workflowDir, "toggle-private.md"), TOGGLE_PRIVATE_MD, "utf8");
    }
    return {
      harness,
      wired: true,
      files,
      note: dry
        ? "[dry-run] Would install capture and update Antigravity mcp_config.json and /continue + /toggle-private workflows."
        : "Installed Antigravity capture and wired Streamable HTTP MCP + /continue & /toggle-private workflows.",
    };
  }

  if (harness === "pi") {
    const piSettings = path.join(home, ".pi", "agent", "settings.json");
    if (!dry) {
      const existing = readExistingJsonObject(piSettings);
      if (!existing.ok) return { harness, wired: false, files: [], note: existing.reason };
      const cfg = existing.data;
      // Pi entries are a source string or `{ source, ... }`; replace any of ours (including a
      // 1.x one, which would load alongside and clash) with the spec for this CLI's release line.
      const isOurs = (entry: unknown): boolean => {
        const source =
          typeof entry === "object" && entry !== null
            ? (entry as { source?: unknown }).source
            : entry;
        return typeof source === "string" && PI_EXTENSION_SOURCE_RE.test(source);
      };
      const current = Array.isArray(cfg.packages) ? (cfg.packages as unknown[]) : [];
      const packages = [...current.filter((entry) => !isOurs(entry)), PI_EXTENSION_SOURCE];
      writeJsonAtomic(piSettings, { ...cfg, packages }, 0o600);
    }
    return {
      harness,
      wired: true,
      files: [piSettings],
      note: dry
        ? `[dry-run] Would register ${PI_EXTENSION_SOURCE} in ~/.pi/agent/settings.json.`
        : `Registered ${PI_EXTENSION_SOURCE} in ~/.pi/agent/settings.json.`,
    };
  }

  // Aeven and DeepSeek Harness: the plugin's bundle patch reads client.json itself.
  return {
    harness,
    wired: true,
    files: [],
    note: `Add ${CORDIS_PLUGIN_PACKAGE} to your bundle; it reads ${clientConfigPath(env)}.`,
  };
}
