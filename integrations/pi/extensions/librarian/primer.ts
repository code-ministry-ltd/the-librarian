// Primer delivery via `before_agent_start` (v2 — zero unsolicited journal injection).
// Fetches `GET /primer.md` with Bearer auth once per process (byte-stable for prompt
// caching), failing soft to `DEFAULT_PRIMER_FALLBACK`.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PRIMER_FALLBACK, deriveServerUrl } from "./capture-helpers.mjs";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 64 * 1024;

interface PrimerSourceConfig {
  endpoint: string;
  token?: string | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export function primerUrl(endpoint: string): string | null {
  return deriveServerUrl(endpoint, "/primer.md");
}

export function createPrimerSource(config: PrimerSourceConfig): () => Promise<string> {
  const url = primerUrl(config.endpoint);
  const token = config.token?.trim();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetchImpl = config.fetchImpl ?? fetch;
  let cached: string | null = null;

  return async function getPrimer(): Promise<string> {
    if (cached !== null) return cached;
    if (!url) return DEFAULT_PRIMER_FALLBACK;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { accept: "text/markdown, text/plain;q=0.9" };
      if (token) headers.authorization = `Bearer ${token}`;
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status !== 200) return DEFAULT_PRIMER_FALLBACK;
      const text = await response.text();
      if (!text.trim() || Buffer.byteLength(text, "utf8") > maxBytes) {
        return DEFAULT_PRIMER_FALLBACK;
      }
      cached = text.trim();
      return cached;
    } catch {
      return DEFAULT_PRIMER_FALLBACK;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function registerPrimerHook(pi: ExtensionAPI, getPrimer: () => Promise<string>): void {
  pi.on("before_agent_start", async (event) => {
    try {
      const primer = await getPrimer();
      if (!primer.trim()) return;
      return { systemPrompt: `${event.systemPrompt}\n\n${primer}` };
    } catch {
      return;
    }
  });
}
