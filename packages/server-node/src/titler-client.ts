// OpenAI-compatible HTTP `LlmClient` for optional self-hosted session titling.
// Works with local inference servers (e.g. llama-swap / Ollama / vLLM at $0 with
// no API key) as well as hosted OpenAI-compatible endpoints.

import type { LlmClient } from "@the-librarian/core";
import type { ServerLlmConfig } from "./config.js";

export const DEFAULT_LLM_TIMEOUT_MS = 30_000;

export function createOpenAiCompatibleLlmClient(
  config: ServerLlmConfig,
  options: {
    timeoutMs?: number | undefined;
    fetchImpl?: typeof fetch | undefined;
  } = {},
): LlmClient {
  const endpoint = `${config.baseUrl.replace(/(^|[^/])\/+$/, "$1")}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    async complete(req) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (config.apiKey) {
        headers.authorization = `Bearer ${config.apiKey}`;
      }

      const response = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: config.model,
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
          max_tokens: req.maxTokens,
          temperature: 0.1,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Titler LLM request failed with status ${response.status}.`);
      }

      const data = (await response.json()) as {
        choices?: { message?: { content?: unknown } }[];
      };
      const content = data.choices?.[0]?.message?.content;
      return { text: typeof content === "string" ? content : "" };
    },
  };
}
