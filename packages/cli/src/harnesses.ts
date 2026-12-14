// Detection and v2.0 auto-wiring for all 8 supported agent harnesses:
// Claude Code, Codex, OpenCode, Pi, Hermes, Antigravity, Aeven, DeepSeek Harness.
//
// Invariants (AGENTS.md §2, §6):
// - Zero `/journal.md` hooks and zero `/handoff` or `/takeover` slash commands.
// - Bearer tokens go in `Authorization` headers or 0600 env/config files, never URLs.
// - Writes `/continue` and `/toggle-private` where the harness uses markdown commands.

import fs from "node:fs";
import path from "node:path";
import { ALL_HARNESSES, resolveHome, type HarnessId } from "./client-config.js";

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

function readJsonObject(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

function upsertEnvLine(filePath: string, key: string, value: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  } catch {
    // New .env file.
  }
  const safeVal = JSON.stringify(value);
  const prefix = `${key}=`;
  let replaced = false;
  const next = lines.map((line) => {
    if (line.startsWith(prefix)) {
      replaced = true;
      return `${prefix}${safeVal}`;
    }
    return line;
  });
  if (!replaced) {
    if (next.length > 0 && next[next.length - 1] === "") next.pop();
    next.push(`${prefix}${safeVal}`);
  }
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${next.join("\n").replace(/\n*$/, "")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, filePath);
}

function upsertCodexToml(existing: string, target: HarnessWireTarget): string {
  // Replace any existing `[mcp_servers.librarian]` (and nested `.http_headers`) block cleanly.
  const lines = existing.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      skipping =
        trimmed === "[mcp_servers.librarian]" || trimmed.startsWith("[mcp_servers.librarian.");
    }
    if (!skipping) kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();

  const block = [
    "[mcp_servers.librarian]",
    `url = ${JSON.stringify(target.mcpUrl)}`,
    "",
    "[mcp_servers.librarian.http_headers]",
    `Authorization = ${JSON.stringify(`Bearer ${target.token}`)}`,
    'X-Librarian-Harness = "codex"',
  ];
  return `${[...kept, ...(kept.length > 0 ? [""] : []), ...block].join("\n")}\n`;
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

export function parseHarnessList(raw: string | undefined): HarnessId[] | null {
  if (!raw) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const valid: HarnessId[] = [];
  for (const p of parts) {
    if (ALL_HARNESSES.includes(p as HarnessId) && !valid.includes(p as HarnessId)) {
      valid.push(p as HarnessId);
    }
  }
  return valid;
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
    const cmdDir = path.join(home, ".claude", "commands");
    const files = [
      claudeJson,
      path.join(cmdDir, "continue.md"),
      path.join(cmdDir, "toggle-private.md"),
    ];
    if (!dry) {
      const cfg = readJsonObject(claudeJson);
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
      // Remove stale v1 handoff/takeover commands if present.
      for (const stale of ["handoff.md", "takeover.md"]) {
        try {
          fs.unlinkSync(path.join(cmdDir, stale));
        } catch {
          // Not present.
        }
      }
    }
    return {
      harness,
      wired: true,
      files,
      note: dry
        ? "[dry-run] Would wire Claude Code MCP server and /continue + /toggle-private commands."
        : "Wired Claude Code Streamable HTTP MCP + /continue & /toggle-private commands.",
    };
  }

  if (harness === "codex") {
    const tomlPath = path.join(home, ".codex", "config.toml");
    if (!dry) {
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
      files: [tomlPath],
      note: dry
        ? "[dry-run] Would update ~/.codex/config.toml [mcp_servers.librarian]."
        : "Wired Codex Streamable HTTP MCP server in ~/.codex/config.toml.",
    };
  }

  if (harness === "opencode") {
    const ocFile = path.join(xdgConfig, "opencode", "opencode.json");
    const cmdDir = path.join(xdgConfig, "opencode", "commands");
    const files = [
      ocFile,
      path.join(cmdDir, "continue.md"),
      path.join(cmdDir, "toggle-private.md"),
    ];
    if (!dry) {
      const cfg = readJsonObject(ocFile);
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
        ? "[dry-run] Would update OpenCode opencode.json MCP entry and v2 slash commands."
        : "Wired OpenCode remote MCP + /continue & /toggle-private commands.",
    };
  }

  if (harness === "hermes") {
    const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");
    const cfgPath = path.join(hermesHome, "librarian", "config.json");
    const envPath = path.join(hermesHome, ".env");
    const files = [cfgPath, envPath];
    if (!dry) {
      const existing = readJsonObject(cfgPath);
      writeJsonAtomic(
        cfgPath,
        {
          ...existing,
          endpoint: target.mcpUrl,
          machine: target.machine,
          auto_save: existing.auto_save !== false,
        },
        0o600,
      );
      upsertEnvLine(envPath, "LIBRARIAN_AGENT_TOKEN", target.token);
    }
    return {
      harness,
      wired: true,
      files,
      note: dry
        ? "[dry-run] Would write Hermes librarian/config.json and LIBRARIAN_AGENT_TOKEN in .env."
        : "Wired Hermes memory provider config.json + LIBRARIAN_AGENT_TOKEN (.env 0600).",
    };
  }

  if (harness === "antigravity") {
    const agDir = fs.existsSync(path.join(home, ".gemini", "antigravity-cli"))
      ? path.join(home, ".gemini", "antigravity-cli")
      : path.join(home, ".gemini", "antigravity");
    const mcpFile = path.join(agDir, "mcp_config.json");
    if (!dry) {
      const cfg = readJsonObject(mcpFile);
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
      writeJsonAtomic(mcpFile, { ...cfg, mcpServers }, 0o600);
    }
    return {
      harness,
      wired: true,
      files: [mcpFile],
      note: dry
        ? "[dry-run] Would update Antigravity mcp_config.json."
        : "Wired Antigravity Streamable HTTP MCP entry in mcp_config.json.",
    };
  }

  if (harness === "pi") {
    const piSettings = path.join(home, ".pi", "agent", "settings.json");
    if (!dry) {
      const cfg = readJsonObject(piSettings);
      const packages = Array.isArray(cfg.packages) ? [...(cfg.packages as unknown[])] : [];
      if (!packages.includes("npm:@the-librarian/pi-extension")) {
        packages.push("npm:@the-librarian/pi-extension");
      }
      writeJsonAtomic(piSettings, { ...cfg, packages }, 0o600);
    }
    return {
      harness,
      wired: true,
      files: [piSettings],
      note: dry
        ? "[dry-run] Would register @the-librarian/pi-extension in ~/.pi/agent/settings.json."
        : "Registered @the-librarian/pi-extension in ~/.pi/agent/settings.json (source ~/.config/the-librarian/env.sh).",
    };
  }

  // Aeven / DeepSeek Harness (Cordis bundle plugin reads LIBRARIAN_MCP_URL & LIBRARIAN_AGENT_TOKEN).
  const envSnippet = path.join(xdgConfig, "the-librarian", "env.sh");
  return {
    harness,
    wired: true,
    files: [envSnippet],
    note: `Export LIBRARIAN_MCP_URL & LIBRARIAN_AGENT_TOKEN from ${envSnippet} and mount @the-librarian/cordis-plugin.`,
  };
}
