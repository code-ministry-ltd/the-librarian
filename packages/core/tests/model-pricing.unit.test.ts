import { describe, expect, it } from "vitest";
import {
  canonicalizeModel,
  estimateUsageCost,
  MODEL_PRICING_TABLE,
  MODEL_PRICING_VERSION,
  normalizeProviderUsage,
  resolveModelPrice,
} from "../src/model-pricing.js";

describe("model-pricing", () => {
  it("exports a versioned pricing table and canonicalises provider prefixes, Bedrock IDs, and snapshot dates", () => {
    expect(MODEL_PRICING_VERSION).toMatch(/^\d{4}-\d{2}$/);
    expect(MODEL_PRICING_TABLE.version).toBe(MODEL_PRICING_VERSION);
    expect(MODEL_PRICING_TABLE.models["opus-4.6"]).toBeDefined();

    expect(canonicalizeModel("anthropic/claude-opus-4-6-20260901")).toBe("opus-4.6");
    expect(canonicalizeModel("openrouter/anthropic/claude-sonnet-4-5-2025-11-20")).toBe(
      "sonnet-4.5",
    );
    expect(canonicalizeModel("us.anthropic.claude-3-5-haiku-20241022-v1:0")).toBe("haiku-3.5");
    expect(canonicalizeModel("anthropic.claude-3-5-sonnet-20241022-v2:0")).toBe("sonnet-3.5");
    expect(canonicalizeModel("openai/gpt-5-codex-2026-06-01")).toBe("gpt-5-codex");
    expect(canonicalizeModel("llama-swap/qwen3.8-flash-next")).toBe("qwen3.8-flash-next");
    expect(canonicalizeModel("   ")).toBe("unknown");
  });

  it("normalises Anthropic, OpenAI (subtracting cached input AND reasoning output), and direct usage without double-counting", () => {
    // Anthropic: input_tokens is already uncached; output_tokens includes thinking_tokens.
    expect(
      normalizeProviderUsage("anthropic", {
        input_tokens: 1200,
        cache_read_input_tokens: 8000,
        cache_creation_input_tokens: 400,
        output_tokens: 350,
        thinking_tokens: 100,
      }),
    ).toEqual({
      inputUncached: 1200,
      cacheRead: 8000,
      cacheWrite: 400,
      output: 250,
      reasoning: 100,
    });

    // OpenAI / Codex: input_tokens includes cached_input_tokens AND output_tokens includes reasoning_output_tokens.
    const openaiUsage = normalizeProviderUsage("openai", {
      input_tokens: 10_000,
      cached_input_tokens: 8_500,
      output_tokens: 600,
      reasoning_output_tokens: 200,
    });
    expect(openaiUsage).toEqual({
      inputUncached: 1500,
      cacheRead: 8500,
      cacheWrite: 0,
      output: 400,
      reasoning: 200,
    });
    // End-to-end cost check: 600 total output tokens on o3 ($8/1M) = $0.0048, NOT $0.0064 (no double-count!).
    const o3Estimate = estimateUsageCost(openaiUsage, resolveModelPrice("o3"));
    const expectedO3Cost = (1500 / 1e6) * 2 + (8500 / 1e6) * 0.5 + (600 / 1e6) * 8;
    expect(o3Estimate.costUsd).toBeCloseTo(expectedO3Cost, 9);

    // OpenAI nested details shape (both Responses API `input_tokens_details` and Chat Completions `prompt_tokens_details`).
    expect(
      normalizeProviderUsage("openai", {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 700 },
        output_tokens: 300,
        output_tokens_details: { reasoning_tokens: 120 },
      }),
    ).toEqual({
      inputUncached: 300,
      cacheRead: 700,
      cacheWrite: 0,
      output: 180,
      reasoning: 120,
    });
    expect(
      normalizeProviderUsage("openai", {
        prompt_tokens: 500,
        prompt_tokens_details: { cached_tokens: 900 },
        completion_tokens: 100,
        completion_tokens_details: { reasoning_tokens: 40 },
      }),
    ).toEqual({
      inputUncached: 0,
      cacheRead: 900,
      cacheWrite: 0,
      output: 60,
      reasoning: 40,
    });

    // Direct (Pi / OpenCode).
    expect(
      normalizeProviderUsage("direct", {
        input_uncached: 400,
        cache_read: 1600,
        cache_write: 0,
        output: 250,
        reasoning: 50,
      }),
    ).toEqual({
      inputUncached: 400,
      cacheRead: 1600,
      cacheWrite: 0,
      output: 250,
      reasoning: 50,
    });
  });

  it("resolves exact, longest-prefix, local-provider ($0), override, and prototype-safe keys cleanly", () => {
    const opusPrice = resolveModelPrice("anthropic/claude-opus-4-6-20260901");
    expect(opusPrice).not.toBeNull();

    // Exact + cacheWrite + reasoning cost & cache savings calculation.
    const estimate = estimateUsageCost(
      {
        inputUncached: 1_000_000,
        cacheRead: 1_000_000,
        cacheWrite: 1_000_000,
        output: 500_000,
        reasoning: 500_000,
      },
      opusPrice,
    );
    expect(estimate.costSource).toBe("estimated");
    // $5 uncached + $0.50 cacheRead + $6.25 cacheWrite + $25 output(1M total) = $36.75.
    expect(estimate.costUsd).toBeCloseTo(36.75, 6);
    expect(estimate.cacheSavingsUsd).toBeCloseTo(4.5, 6);
    expect(estimate.cacheHitRate).toBeCloseTo(1 / 3, 6);

    // Longest-prefix matching: `gpt-5.2-codex` -> `gpt-5`, `gpt-5-mini-2026` -> `gpt-5-mini` (not `gpt-5`).
    expect(resolveModelPrice("gpt-5.2-codex")).toEqual(MODEL_PRICING_TABLE.models["gpt-5"]);
    expect(resolveModelPrice("gpt-5-mini-preview")).toEqual(
      MODEL_PRICING_TABLE.models["gpt-5-mini"],
    );
    expect(resolveModelPrice("opus-5.5")).toEqual(MODEL_PRICING_TABLE.models["opus-5"]);

    // Local provider prefixes ALWAYS resolve to $0 even if the underlying model name matches a hosted model.
    expect(resolveModelPrice("ollama/deepseek-chat")).toEqual({
      inputUncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(resolveModelPrice("vllm/deepseek-reasoner")).toEqual({
      inputUncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(resolveModelPrice("local/my-custom-model")).toEqual({
      inputUncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });
    expect(resolveModelPrice("qwen3.8-flash-next")).toEqual({
      inputUncached: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    });

    // Hosted open-weight providers do NOT falsely resolve to $0.
    expect(resolveModelPrice("groq/llama-3.3-70b")).toBeNull();
    expect(resolveModelPrice("mistral/mistral-large-latest")).toBeNull();

    // Exact cost reported by harness wins over estimated cost (including exact 0),
    // while negative/NaN exactCostUsd falls back to estimation.
    const exact = estimateUsageCost(
      { inputUncached: 500_000, cacheRead: 500_000, cacheWrite: 0, output: 100_000, reasoning: 0 },
      opusPrice,
      1.23,
    );
    expect(exact.costSource).toBe("exact");
    expect(exact.costUsd).toBe(1.23);
    expect(exact.cacheSavingsUsd).toBeCloseTo(2.25, 6);

    const exactZero = estimateUsageCost(
      { inputUncached: 100_000, cacheRead: 0, cacheWrite: 0, output: 10_000, reasoning: 0 },
      opusPrice,
      0,
    );
    expect(exactZero.costSource).toBe("exact");
    expect(exactZero.costUsd).toBe(0);

    const exactUnknownModel = estimateUsageCost(
      { inputUncached: 100_000, cacheRead: 50_000, cacheWrite: 0, output: 10_000, reasoning: 0 },
      null,
      0.42,
    );
    expect(exactUnknownModel).toMatchObject({
      costUsd: 0.42,
      costSource: "exact",
      cacheSavingsUsd: 0,
    });

    const prefixOverride = resolveModelPrice("custom-model-v2", {
      "custom-model": { inputUncached: 1, cacheRead: 0.1, cacheWrite: 1, output: 2 },
    });
    expect(prefixOverride?.output).toBe(2);

    const badExact = estimateUsageCost(
      { inputUncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      opusPrice,
      Number.NaN,
    );
    expect(badExact.costSource).toBe("estimated");
    expect(badExact.costUsd).toBeCloseTo(5, 6);

    const negativeExact = estimateUsageCost(
      { inputUncached: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      opusPrice,
      -2,
    );
    expect(negativeExact.costSource).toBe("estimated");
    expect(negativeExact.costUsd).toBeCloseTo(5, 6);

    // User overrides win over built-in defaults AND local prefixes (including mixed-case override keys).
    const overridden = resolveModelPrice("ollama/deepseek-chat", {
      "ollama/deepseek-chat": { inputUncached: 0.1, cacheRead: 0.01, cacheWrite: 0.1, output: 0.2 },
    });
    expect(overridden?.output).toBe(0.2);
    const mixedCaseOverride = resolveModelPrice("anthropic/claude-opus-4-6-20260901", {
      "Opus-4.6": { inputUncached: 1, cacheRead: 0.1, cacheWrite: 1, output: 3 },
    });
    expect(mixedCaseOverride?.output).toBe(3);

    // Prototype keys never match Object.prototype and never poison costs with NaN.
    expect(resolveModelPrice("constructor")).toBeNull();
    expect(resolveModelPrice("__proto__")).toBeNull();
    expect(resolveModelPrice("toString")).toBeNull();

    // Zero input tokens -> cacheHitRate 0 (no NaN); unknown model -> costSource "unknown".
    const zeroInput = estimateUsageCost(
      { inputUncached: 0, cacheRead: 0, cacheWrite: 0, output: 500, reasoning: 0 },
      null,
    );
    expect(zeroInput).toEqual({
      costUsd: 0,
      costSource: "unknown",
      cacheSavingsUsd: 0,
      cacheHitRate: 0,
    });
  });
});
