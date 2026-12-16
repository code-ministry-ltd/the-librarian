// Cordis plugin configuration schema and environment resolution (The Librarian 2.0).
//
// Follows Aeven & DeepSeek Harness conventions: every tunable value is declared
// in the exported Schemastery `Config` schema with safe defaults so deployments
// can override any setting in `cordis.patch.yml` without editing code, while
// zero-config users get The Librarian's `client.json` (written by `librarian install`;
// `LIBRARIAN_CONFIG` names another file). LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN are
// never read: Librarian 1.x exports those for its own server.

import Schema from "@deepseek-ai/schemastery";
import { loadSettings } from "./capture-helpers.mjs";
import { deriveServerOrigin } from "./http.js";

export type CordisHarnessId = "aeven" | "deepseek-harness" | "cordis";

const DEFAULT_TIMEOUT_MS = 3_000;
const DEFAULT_SECTION_ORDER = 500;

export interface Config {
  /** Which harness mounted this bundle — used for transcript attribution. */
  harness: CordisHarnessId;
  /** Optional override for client.json `mcpUrl` (e.g. `https://host/mcp`). */
  endpoint: string;
  /** Optional override for client.json `token`. Never logged. */
  token: string;
  /** Optional override for machine label (defaults to client.json `machine` or `os.hostname()`). */
  machine: string;
  /** Per-request HTTP timeout in milliseconds for awareness/primer/capture calls. */
  timeoutMs: number;
  /**
   * Inject the Librarian v2 primer into `ctx.systemPrompt`. Defaults to `true` in
   * `cordis.avn.patch.yml` (Aeven's mcp-client only hands instructions to tool-search)
   * and `false` in `cordis.dsh.patch.yml` (`dsh-mcp-client` injects them natively).
   */
  injectPrimer: boolean;
  /** Capture completed turns, tool breadcrumbs, and token usage to `POST /transcript` (fail-soft). */
  autoSave: boolean;
  /** Allow in-conversation private mode (`[librarian:private=on]`). Overridden if server policy sets `allow_private_mode: false`. */
  allowPrivateMode: boolean;
  /** Sort order for the `the-librarian` section in `ctx.systemPrompt`. */
  sectionOrder: number;
}

export const Config: Schema<Partial<Config>, Config> = Schema.object({
  harness: Schema.union(["aeven", "deepseek-harness", "cordis"] as const).default("cordis"),
  endpoint: Schema.string().default("").description("Override the server URL from client.json"),
  token: Schema.string()
    .role("secret")
    .default("")
    .description("Override the token from client.json"),
  machine: Schema.string()
    .default("")
    .description("Override the machine label from client.json / hostname"),
  timeoutMs: Schema.number().min(1).default(DEFAULT_TIMEOUT_MS),
  injectPrimer: Schema.boolean().default(false),
  autoSave: Schema.boolean().default(true),
  allowPrivateMode: Schema.boolean().default(true),
  sectionOrder: Schema.number().default(DEFAULT_SECTION_ORDER),
});

export interface RuntimeConfig {
  readonly configured: boolean;
  readonly harness: CordisHarnessId;
  readonly origin: string | null;
  readonly endpoint: string | null;
  readonly token: string | null;
  readonly machine: string;
  readonly timeoutMs: number;
  readonly injectPrimer: boolean;
  readonly autoSave: boolean;
  readonly allowPrivateMode: boolean;
  readonly sectionOrder: number;
}

/**
 * Merge validated Cordis plugin config with The Librarian's client.json (`env` only locates
 * that file: LIBRARIAN_CONFIG, XDG_CONFIG_HOME, HOME).
 * Never throws: missing or non-http(s) endpoint yields `configured: false` so
 * the plugin stays dormant and fail-soft.
 */
export function resolveRuntimeConfig(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const settings = loadSettings(env);
  const endpointRaw = config.endpoint.trim() || settings.mcpUrl;
  const tokenRaw = config.token.trim() || settings.token;
  const origin = deriveServerOrigin(endpointRaw);
  const configured = origin !== null && tokenRaw.length > 0;
  const machine = config.machine.trim() || settings.machine;

  return {
    configured,
    harness: config.harness,
    origin,
    endpoint: endpointRaw || null,
    token: tokenRaw || null,
    machine,
    timeoutMs: config.timeoutMs,
    injectPrimer: config.injectPrimer,
    autoSave: config.autoSave && settings.autoSave,
    allowPrivateMode: config.allowPrivateMode && settings.allowPrivateMode,
    sectionOrder: config.sectionOrder,
  };
}
