// Canonical CLI usage text (consumed by `scripts/docs-gen.mjs`) and zero-dep arg parser.

export const CLI_VERSION = "2.0.0-beta.3"; // x-release-please-version
/** A pre-release (`2.0.0-beta.N`) is a 2.0 beta, published to npm `next`. */
export const IS_PRERELEASE = CLI_VERSION.includes("-");
/** 1.x uses npm latest. 2.x uses next for betas and stable for releases. */
const releaseTag = IS_PRERELEASE ? "next" : "stable";
export const CLI_PACKAGE = `@the-librarian/cli@${releaseTag}`;
/** The Cordis plugin (Aeven, DeepSeek Harness) from the same npm tag as this CLI. */
export const CORDIS_PLUGIN_PACKAGE = `@the-librarian/cordis-plugin@${releaseTag}`;
export const DEFAULT_CLOUD_URL = "https://the-librarian.codeministry.net";
export const DEFAULT_LOCAL_PORT = 8787;
export const DEFAULT_LOCAL_HOST = "127.0.0.1";

export function cliUsage(prerelease = IS_PRERELEASE): string {
  return [
    `The Librarian CLI${prerelease ? " (2.0 beta)" : ""} — Lossless transcript memory & token analytics for AI agents`,
    "",
    "Usage:",
    "  librarian <command> [options]",
    "",
    "Commands:",
    "  install               Set up a local server, pair a remote self-hosted server, or connect Cloud, and wire detected harnesses",
    "  private               Toggle privacy for the current harness session only",
    "  update                Refresh the local background service and re-wire configured harnesses",
    "  admin-token           Show this server's admin token (you sign in to the dashboard with it)",
    "  server <subcommand>   Manage the self-hosted server: up | down | status | logs | doctor",
    "  import                Backfill historical turns, tool breadcrumbs, and token usage from all 8 harnesses on this machine",
    "  status                Show connected server, daemon state, and wired harnesses",
    "  doctor                Run end-to-end health, auth, permission, and harness diagnostics",
    "",
    "Install options:",
    "  --local               Install/configure the local background service (default)",
    "  --remote <url>        Connect to a remote self-hosted Librarian (e.g. over Tailscale)",
    "  --pair-code <code>    Exchange an 8-char pairing code from a remote Librarian (with --remote)",
    "  --token <token>       Explicit bearer token (alternative to --pair-code)",
    "  --cloud               Connect to The Librarian Cloud via browser device-login",
    `  --cloud-url <url>     Override Cloud origin (default ${DEFAULT_CLOUD_URL})`,
    "  --harnesses <list>    Comma-separated harnesses to wire (default: auto-detect all installed)",
    "                        Values: claude,codex,opencode,pi,hermes,antigravity,aeven,deepseek-harness",
    "  --switch-codex        Switch an existing Librarian 1.x Codex connection to 2.0",
    "  --data-dir <path>     Self-hosted server data directory (default ~/.local/share/the-librarian)",
    "  --access <who>        Who can reach a local server: tailscale (recommended), local or network.",
    "                        Asked interactively when neither --access nor --host is given",
    `  --host <address>      Listen on this exact address instead (another VPN, a specific interface; default ${DEFAULT_LOCAL_HOST})`,
    `  --port <port>         Bind port for local server (default ${DEFAULT_LOCAL_PORT})`,
    "  --machine <label>     Override machine label (default: hostname)",
    "  --no-service          Skip systemd/launchd service installation (write config & wire harnesses only)",
    "  --dry-run             Preview planned changes without writing files or starting services",
    "",
    "Server subcommands:",
    "  librarian server up [--foreground] [--host <h>] [--port <p>] [--data-dir <dir>]",
    "  librarian server down [--data-dir <dir>]",
    "  librarian server status [--data-dir <dir>]",
    "  librarian server logs [--lines <n>] [--data-dir <dir>]",
    "  librarian server doctor [--data-dir <dir>]",
    "",
    "Import options:",
    "  --harness <list>      Comma-separated harnesses to import (default: all 8)",
    "  --since <YYYY-MM-DD>  Only import sessions with activity on or after this UTC date",
    "  --direct              Write directly into local SQLite under --data-dir instead of POST /transcript",
    "  --data-dir <path>     Local server data directory (with --direct)",
    "  --dry-run             Scan and report counts without uploading or writing",
    "",
    "Import-v1 options:",
    "",
    "Global flags:",
    "  -h, --help            Show this help text",
    "  -v, --version         Print CLI version",
    "",
  ].join("\n");
}

interface ParsedArgs {
  readonly positionals: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

const VALUE_FLAGS = new Set([
  "remote",
  "pair-code",
  "token",
  "cloud-url",
  "harnesses",
  "harness",
  "data-dir",
  "host",
  "access",
  "port",
  "machine",
  "since",
  "out",
  "lines",
]);

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
      continue;
    }
    if (arg === "-v" || arg === "--version") {
      flags.version = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 2) {
        const key = arg.slice(2, eqIdx);
        flags[key] = arg.slice(eqIdx + 1);
        continue;
      }
      const key = arg.slice(2);
      if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
        flags[key] = argv[i + 1]!;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

export function stringFlag(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function boolFlag(flags: ParsedArgs["flags"], key: string): boolean {
  return flags[key] === true;
}

export function parsePositiveInt(
  raw: string | undefined,
  opts: { readonly min?: number; readonly max?: number } = {},
): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  const min = opts.min ?? 1;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}
