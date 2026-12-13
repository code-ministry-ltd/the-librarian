// Model canonicalisation, cross-provider token normalisation, and versioned pricing/cache-savings math (spec §7.1).

export interface TokenUsageCounts {
  /** Uncached input tokens (true cache misses). */
  inputUncached: number;
  /** Cached input tokens read from prompt cache (true cache hits). */
  cacheRead: number;
  /** Tokens written into prompt cache. */
  cacheWrite: number;
  /** Visible (non-reasoning) output tokens. Total billed output = `output + reasoning`. */
  output: number;
  /** Reasoning / thinking output tokens (disjoint from `output`). */
  reasoning: number;
}

export interface ModelPrice {
  /** USD per 1,000,000 uncached input tokens. */
  inputUncached: number;
  /** USD per 1,000,000 cached input (cache-read) tokens. */
  cacheRead: number;
  /** USD per 1,000,000 cache-creation tokens. */
  cacheWrite: number;
  /** USD per 1,000,000 output tokens (applied to `output + reasoning`). */
  output: number;
}

export interface VersionedPricingTable {
  version: string;
  models: Readonly<Record<string, ModelPrice>>;
}

export interface UsageCostEstimate {
  costUsd: number;
  costSource: "exact" | "estimated" | "unknown";
  cacheSavingsUsd: number;
  cacheHitRate: number;
}

export const MODEL_PRICING_VERSION = "2026-12" as const;

const LOCAL_PROVIDERS = ["ollama", "lmstudio", "vllm", "llama-swap", "local"] as const;
const HOSTED_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "google-vertex",
  "vertex",
  "bedrock",
  "openrouter",
  "azure",
  "xai",
  "deepseek",
  "mistral",
  "moonshot",
  "groq",
  "together",
  "fireworks",
] as const;
const BEDROCK_PROVIDERS = ["anthropic", "amazon", "meta", "mistral", "cohere", "deepseek"] as const;

const LOCAL_PROVIDER_PREFIX_RE = new RegExp(`^(?:${LOCAL_PROVIDERS.join("|")})\\/`, "i");

const HOSTED_PROVIDER_PREFIX_RE = new RegExp(
  `^(?:${HOSTED_PROVIDERS.join("|")})\\/|^(?:(?:us|eu|ap)\\.)?(?:${BEDROCK_PROVIDERS.join("|")})\\.`,
  "i",
);

const PROVIDER_PREFIX_RE = new RegExp(
  `^(?:${[...HOSTED_PROVIDERS, ...LOCAL_PROVIDERS].join("|")})\\/`,
  "i",
);

const BEDROCK_PREFIX_RE = new RegExp(`^(?:(?:us|eu|ap)\\.)?(?:${BEDROCK_PROVIDERS.join("|")})\\.`);

const SNAPSHOT_DATE_RE = /(?:[-@](?:20\d{2}-?\d{2}-?\d{2}|\d{8}|latest))$/i;

const LOCAL_MODEL_PATTERNS: readonly RegExp[] = [
  /^qwen/,
  /^llama/,
  /^codellama/,
  /^mistral/,
  /^gemma/,
  /^phi-/,
  /^subagent$/,
  /^local-/,
  /-gguf$/,
];

/**
 * Built-in pricing table (USD per 1M tokens) for common hosted models plus $0 local families.
 * Users can override or extend any entry via `meta` pricing overrides.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPrice>> = {
  // Anthropic Claude families
  "opus-4": { inputUncached: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "opus-4.1": { inputUncached: 15, cacheRead: 1.5, cacheWrite: 18.75, output: 75 },
  "opus-4.5": { inputUncached: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  "opus-4.6": { inputUncached: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  "opus-5": { inputUncached: 5, cacheRead: 0.5, cacheWrite: 6.25, output: 25 },
  "sonnet-4": { inputUncached: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "sonnet-4.5": { inputUncached: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "sonnet-4.6": { inputUncached: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
  "haiku-4.5": { inputUncached: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 },
  "haiku-3.5": { inputUncached: 0.8, cacheRead: 0.08, cacheWrite: 1, output: 4 },
  // OpenAI / Codex families
  "gpt-5": { inputUncached: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10 },
  "gpt-5-mini": { inputUncached: 0.25, cacheRead: 0.025, cacheWrite: 0.25, output: 2 },
  "gpt-5-codex": { inputUncached: 1.25, cacheRead: 0.125, cacheWrite: 1.25, output: 10 },
  "gpt-4.1": { inputUncached: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  "gpt-4.1-mini": { inputUncached: 0.4, cacheRead: 0.1, cacheWrite: 0.4, output: 1.6 },
  o3: { inputUncached: 2, cacheRead: 0.5, cacheWrite: 2, output: 8 },
  "o4-mini": { inputUncached: 1.1, cacheRead: 0.275, cacheWrite: 1.1, output: 4.4 },
  // Google Gemini families
  "gemini-2.5-pro": { inputUncached: 1.25, cacheRead: 0.3125, cacheWrite: 1.25, output: 10 },
  "gemini-2.5-flash": { inputUncached: 0.3, cacheRead: 0.075, cacheWrite: 0.3, output: 2.5 },
  "gemini-3-pro": { inputUncached: 2, cacheRead: 0.2, cacheWrite: 2, output: 12 },
  "gemini-3-flash": { inputUncached: 0.5, cacheRead: 0.05, cacheWrite: 0.5, output: 3 },
  // DeepSeek hosted
  "deepseek-chat": { inputUncached: 0.27, cacheRead: 0.07, cacheWrite: 0.27, output: 1.1 },
  "deepseek-reasoner": { inputUncached: 0.55, cacheRead: 0.14, cacheWrite: 0.55, output: 2.19 },
};

export const MODEL_PRICING_TABLE: VersionedPricingTable = {
  version: MODEL_PRICING_VERSION,
  models: DEFAULT_MODEL_PRICING,
};

const ZERO_PRICE: ModelPrice = {
  inputUncached: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
};

/**
 * Canonicalise a raw harness model string into a stable dashboard model ID:
 * strips provider prefixes (slash & Bedrock dot forms) and snapshot dates, and
 * normalises Claude names (e.g. `anthropic/claude-opus-4-6-20260901` -> `opus-4.6`).
 */
export function canonicalizeModel(raw: string): string {
  let name = raw.trim().toLowerCase();
  if (!name) return "unknown";

  // Strip nested provider prefixes such as `openrouter/anthropic/claude-...`.
  let prev = "";
  while (name !== prev) {
    prev = name;
    name = name.replace(PROVIDER_PREFIX_RE, "");
  }

  // Strip Bedrock regional (`us.anthropic.claude-...-v1:0`) and non-regional (`anthropic.claude-...-v2:0`) IDs.
  name = name.replace(BEDROCK_PREFIX_RE, "").replace(/-v\d+:\d+$/, "");

  // Strip trailing snapshot dates (`-20260901`, `-2025-11-20`, `@20260901`, `-latest`).
  name = name.replace(SNAPSHOT_DATE_RE, "");

  // Normalise Anthropic Claude family strings (`claude-opus-4-6` -> `opus-4.6`,
  // `claude-3-5-sonnet` -> `sonnet-3.5`).
  const claudeNew = /^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?$/.exec(name);
  if (claudeNew) {
    const [, family, major, minor] = claudeNew;
    return minor ? `${family}-${major}.${minor}` : `${family}-${major}`;
  }
  const claudeOld = /^claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku)$/.exec(name);
  if (claudeOld) {
    const [, major, minor, family] = claudeOld;
    return minor ? `${family}-${major}.${minor}` : `${family}-${major}`;
  }

  return name || "unknown";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/**
 * Normalise raw token usage across providers into Librarian's canonical disjoint fields:
 * - `anthropic`: `input_tokens` is ALREADY uncached; `cache_read_input_tokens` and `cache_creation_input_tokens` are additive;
 *   `output_tokens` INCLUDES `thinking_tokens` on Anthropic's Messages API, so subtract `thinking_tokens` when present.
 * - `openai`: `input_tokens` INCLUDES `cached_input_tokens` AND `output_tokens` INCLUDES `reasoning_tokens`;
 *   subtract both so `inputUncached + cacheRead = totalInput` and `output + reasoning = totalOutput` (zero double-counting).
 * - `direct`: already split (`input_uncached`, `cache_read`, `cache_write`, `output`, `reasoning`).
 */
export function normalizeProviderUsage(
  format: "anthropic" | "openai" | "direct",
  raw: Record<string, unknown>,
): TokenUsageCounts {
  if (format === "anthropic") {
    const totalOutput = nonNegInt(raw.output_tokens);
    const reasoning = nonNegInt(raw.thinking_tokens ?? raw.reasoning_tokens);
    return {
      inputUncached: nonNegInt(raw.input_tokens),
      cacheRead: nonNegInt(raw.cache_read_input_tokens),
      cacheWrite: nonNegInt(raw.cache_creation_input_tokens),
      output: Math.max(0, totalOutput - reasoning),
      reasoning,
    };
  }
  if (format === "openai") {
    const totalInput = nonNegInt(raw.input_tokens ?? raw.prompt_tokens);
    const totalOutput = nonNegInt(raw.output_tokens ?? raw.completion_tokens);
    const details = asRecord(raw.input_tokens_details) ?? asRecord(raw.prompt_tokens_details);
    const outDetails =
      asRecord(raw.output_tokens_details) ?? asRecord(raw.completion_tokens_details);
    const cacheRead = nonNegInt(raw.cached_input_tokens ?? details?.cached_tokens);
    const reasoning = nonNegInt(raw.reasoning_output_tokens ?? outDetails?.reasoning_tokens);
    return {
      inputUncached: Math.max(0, totalInput - cacheRead),
      cacheRead,
      cacheWrite: 0,
      output: Math.max(0, totalOutput - reasoning),
      reasoning,
    };
  }
  return {
    inputUncached: nonNegInt(raw.input_uncached ?? raw.inputUncached),
    cacheRead: nonNegInt(raw.cache_read ?? raw.cacheRead),
    cacheWrite: nonNegInt(raw.cache_write ?? raw.cacheWrite),
    output: nonNegInt(raw.output ?? raw.output_tokens),
    reasoning: nonNegInt(raw.reasoning ?? raw.reasoning_tokens),
  };
}

function lookupOwnExact(
  table: Readonly<Record<string, ModelPrice>>,
  key: string,
): ModelPrice | null {
  return Object.hasOwn(table, key) ? (table[key] ?? null) : null;
}

function lookupOwnPrefix(
  table: Readonly<Record<string, ModelPrice>>,
  canonical: string,
): ModelPrice | null {
  let bestKey = "";
  let bestPrice: ModelPrice | null = null;
  for (const [key, price] of Object.entries(table)) {
    if (
      (canonical.startsWith(`${key}-`) || canonical.startsWith(`${key}.`)) &&
      key.length > bestKey.length
    ) {
      bestKey = key;
      bestPrice = price;
    }
  }
  return bestPrice;
}

function normalizeOverrides(
  overrides: Readonly<Record<string, ModelPrice>>,
): Record<string, ModelPrice> {
  const out: Record<string, ModelPrice> = Object.create(null) as Record<string, ModelPrice>;
  for (const [key, price] of Object.entries(overrides)) {
    out[key.trim().toLowerCase()] = price;
  }
  return out;
}

/**
 * Look up per-1M-token pricing for a raw or canonical model name:
 * 1. Explicit user overrides (case-insensitive exact raw, exact canonical, or longest prefix).
 * 2. Local provider prefixes (`ollama/`, `lmstudio/`, `vllm/`, `llama-swap/`, `local/`) -> `$0`.
 * 3. Built-in hosted pricing table (exact canonical, then longest prefix).
 * 4. Built-in local model families (`qwen*`, `llama*`, `mistral*`, `gemma*`, etc.) -> `$0`,
 *    only when the raw model did NOT carry a hosted provider prefix (e.g. `groq/llama-3.3-70b` stays unknown).
 */
export function resolveModelPrice(
  model: string,
  overrides?: Readonly<Record<string, ModelPrice>>,
): ModelPrice | null {
  const trimmed = model.trim().toLowerCase();
  const canonical = canonicalizeModel(model);

  if (overrides) {
    const normalizedOverrides = normalizeOverrides(overrides);
    const exactOverride =
      lookupOwnExact(normalizedOverrides, trimmed) ??
      lookupOwnExact(normalizedOverrides, canonical) ??
      lookupOwnPrefix(normalizedOverrides, canonical);
    if (exactOverride) return exactOverride;
  }

  if (LOCAL_PROVIDER_PREFIX_RE.test(trimmed)) {
    return ZERO_PRICE;
  }

  const hosted =
    lookupOwnExact(DEFAULT_MODEL_PRICING, canonical) ??
    lookupOwnPrefix(DEFAULT_MODEL_PRICING, canonical);
  if (hosted) return hosted;

  if (
    !HOSTED_PROVIDER_PREFIX_RE.test(trimmed) &&
    LOCAL_MODEL_PATTERNS.some((pattern) => pattern.test(canonical))
  ) {
    return ZERO_PRICE;
  }
  return null;
}

/** Compute USD cost, cache hit rate (0..1), and USD saved via prompt caching. */
export function estimateUsageCost(
  usage: TokenUsageCounts,
  price: ModelPrice | null,
  exactCostUsd?: number | null,
): UsageCostEstimate {
  const totalInput = usage.inputUncached + usage.cacheRead + usage.cacheWrite;
  const cacheHitRate = totalInput > 0 ? usage.cacheRead / totalInput : 0;

  const cacheSavingsUsd =
    price !== null
      ? (usage.cacheRead / 1_000_000) * Math.max(0, price.inputUncached - price.cacheRead)
      : 0;

  if (typeof exactCostUsd === "number" && Number.isFinite(exactCostUsd) && exactCostUsd >= 0) {
    return {
      costUsd: exactCostUsd,
      costSource: "exact",
      cacheSavingsUsd,
      cacheHitRate,
    };
  }

  if (price === null) {
    return {
      costUsd: 0,
      costSource: "unknown",
      cacheSavingsUsd: 0,
      cacheHitRate,
    };
  }

  const billedOutputTokens = usage.output + usage.reasoning;
  const costUsd =
    (usage.inputUncached / 1_000_000) * price.inputUncached +
    (usage.cacheRead / 1_000_000) * price.cacheRead +
    (usage.cacheWrite / 1_000_000) * price.cacheWrite +
    (billedOutputTokens / 1_000_000) * price.output;

  return {
    costUsd,
    costSource: "estimated",
    cacheSavingsUsd,
    cacheHitRate,
  };
}
