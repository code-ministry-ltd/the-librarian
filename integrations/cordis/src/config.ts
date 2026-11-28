// Cordis plugin configuration schema and environment resolution.
//
// Follows Aeven & DeepSeek Harness conventions: every tunable value is declared
// in the exported Schemastery `Config` schema with safe defaults so deployments
// can override any setting in `cordis.patch.yml` without editing code, while
// zero-config users get automatic resolution from `LIBRARIAN_MCP_URL` and
// `LIBRARIAN_AGENT_TOKEN`.

import Schema from "@deepseek-ai/schemastery";
import { deriveServerOrigin } from "./http.js";

export type CordisHarnessId = "aeven" | "deepseek-harness" | "cordis";

export const DEFAULT_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_JOURNAL_CHARS = 9_500;
export const DEFAULT_SECTION_ORDER = 500;

export interface Config {
  /** Which harness mounted this bundle — used for transcript attribution. */
  harness: CordisHarnessId;
  /** Optional override for `LIBRARIAN_MCP_URL` (e.g. `https://host/mcp`). */
  endpoint: string;
  /** Optional override for `LIBRARIAN_AGENT_TOKEN`. Never logged. */
  token: string;
  /** Per-request HTTP timeout in milliseconds for awareness/journal/capture calls. */
  timeoutMs: number;
  /**
   * Inject the Librarian primer into `ctx.systemPrompt`. Defaults to `true` in
   * `cordis.avn.patch.yml` (Aeven's mcp-client only hands instructions to tool-search)
   * and `false` in `cordis.dsh.patch.yml` (`dsh-mcp-client` injects them natively).
   */
  injectPrimer: boolean;
  /** Inject the recent conversation journal window into `ctx.systemPrompt`. */
  injectJournal: boolean;
  /** Capture completed prose turns to `POST /transcript` (fail-soft). */
  autoSave: boolean;
  /** Maximum characters requested from `GET /journal.md`. */
  maxJournalChars: number;
  /** Sort order for the `the-librarian` section in `ctx.systemPrompt`. */
  sectionOrder: number;
}

export const Config: Schema<Partial<Config>, Config> = Schema.object({
  harness: Schema.union(["aeven", "deepseek-harness", "cordis"] as const).default("cordis"),
  endpoint: Schema.string().default("").description("Override LIBRARIAN_MCP_URL"),
  token: Schema.string().role("secret").default("").description("Override LIBRARIAN_AGENT_TOKEN"),
  timeoutMs: Schema.number().min(1).default(DEFAULT_TIMEOUT_MS),
  injectPrimer: Schema.boolean().default(false),
  injectJournal: Schema.boolean().default(true),
  autoSave: Schema.boolean().default(true),
  maxJournalChars: Schema.number().min(200).max(50_000).default(DEFAULT_MAX_JOURNAL_CHARS),
  sectionOrder: Schema.number().default(DEFAULT_SECTION_ORDER),
});

export interface RuntimeConfig {
  readonly configured: boolean;
  readonly harness: CordisHarnessId;
  readonly origin: string | null;
  readonly endpoint: string | null;
  readonly token: string | null;
  readonly timeoutMs: number;
  readonly injectPrimer: boolean;
  readonly injectJournal: boolean;
  readonly autoSave: boolean;
  readonly maxJournalChars: number;
  readonly sectionOrder: number;
}

export function isJournalOffByEnv(env: Record<string, string | undefined>): boolean {
  const raw = env.LIBRARIAN_JOURNAL ?? "";
  return ["off", "false", "0", "no"].includes(raw.trim().toLowerCase());
}

export function isAutoSaveOffByEnv(env: Record<string, string | undefined>): boolean {
  return (env.LIBRARIAN_AUTO_SAVE ?? "").trim().toLowerCase() === "false";
}

/**
 * Merge validated Cordis plugin config with process environment variables.
 * Never throws: missing or non-http(s) endpoint yields `configured: false` so
 * the plugin stays dormant and fail-soft.
 */
export function resolveRuntimeConfig(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): RuntimeConfig {
  const endpointRaw = (config.endpoint.trim() || env.LIBRARIAN_MCP_URL?.trim() || "").trim();
  const tokenRaw = (config.token.trim() || env.LIBRARIAN_AGENT_TOKEN?.trim() || "").trim();
  const origin = deriveServerOrigin(endpointRaw);
  const configured = origin !== null && tokenRaw.length > 0;

  return {
    configured,
    harness: config.harness,
    origin,
    endpoint: endpointRaw || null,
    token: tokenRaw || null,
    timeoutMs: config.timeoutMs,
    injectPrimer: config.injectPrimer,
    injectJournal: config.injectJournal && !isJournalOffByEnv(env),
    autoSave: config.autoSave && !isAutoSaveOffByEnv(env),
    maxJournalChars: config.maxJournalChars,
    sectionOrder: config.sectionOrder,
  };
}
