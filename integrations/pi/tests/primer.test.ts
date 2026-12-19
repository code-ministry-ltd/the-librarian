import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { DEFAULT_PRIMER_FALLBACK } from "../extensions/librarian/capture-helpers.mjs";
import {
  createPrimerSource,
  primerUrl,
  registerPrimerHook,
} from "../extensions/librarian/primer.js";

describe("Pi v2 primer delivery (Bearer auth + fail-soft fallback)", () => {
  it("derives same-origin /primer.md and sends Bearer auth with redirect:error", async () => {
    expect(primerUrl("https://lib.example/mcp")).toBe("https://lib.example/primer.md");
    expect(primerUrl("not-a-url")).toBeNull();

    const fakeTok = ["pi", "primer", "tok12345"].join("_");
    let fetchCount = 0;
    let seenAuth = "";
    let seenRedirect = "";
    const getPrimer = createPrimerSource({
      endpoint: "https://lib.example/mcp",
      token: fakeTok,
      fetchImpl: async (_url, init) => {
        fetchCount += 1;
        seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        seenRedirect = String(init?.redirect ?? "");
        return new Response("Custom Pi Primer\n", { status: 200 });
      },
    });

    expect(await getPrimer()).toBe("Custom Pi Primer");
    expect(await getPrimer()).toBe("Custom Pi Primer"); // cached per process
    expect(fetchCount).toBe(1);
    expect(seenAuth).toBe(`Bearer ${fakeTok}`);
    expect(seenRedirect).toBe("error");
  });

  it("falls back to DEFAULT_PRIMER_FALLBACK on non-200 or network error and injects via before_agent_start", async () => {
    const getPrimer = createPrimerSource({
      endpoint: "https://lib.example/mcp",
      fetchImpl: async () => new Response("down", { status: 503 }),
    });
    expect(await getPrimer()).toBe(DEFAULT_PRIMER_FALLBACK);

    let handler:
      ((ev: { systemPrompt: string }) => Promise<{ systemPrompt: string } | undefined>) | undefined;
    const pi = {
      on(_event: string, fn: typeof handler) {
        handler = fn;
      },
    } as unknown as ExtensionAPI;

    registerPrimerHook(pi, async () => "Primer Body");
    const out = await handler!({ systemPrompt: "Base" });
    expect(out?.systemPrompt).toBe("Base\n\nPrimer Body");
  });
});
