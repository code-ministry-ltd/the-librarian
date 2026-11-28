import { describe, expect, it, vi } from "vitest";
import { Config, resolveRuntimeConfig } from "../src/config.js";
import {
  deriveServerOrigin,
  fetchJournal,
  fetchPrimer,
  postTranscript,
  probeHealthz,
} from "../src/http.js";

describe("Config schema and runtime resolution", () => {
  it("fills sensible defaults when given an empty config object", () => {
    const parsed = Config({});
    expect(parsed).toMatchObject({
      harness: "cordis",
      timeoutMs: 3_000,
      injectPrimer: false,
      injectJournal: true,
      autoSave: true,
      maxJournalChars: 9_500,
      sectionOrder: 500,
    });
  });

  it("rejects non-positive timeouts or unsupported harness values", () => {
    expect(() => Config({ timeoutMs: 0 })).toThrow();
    expect(() => Config({ harness: "unknown" as never })).toThrow();
  });

  it("falls back to environment variables and respects LIBRARIAN_JOURNAL and LIBRARIAN_AUTO_SAVE", () => {
    const parsed = Config({ harness: "aeven", injectPrimer: true });
    const resolved = resolveRuntimeConfig(parsed, {
      LIBRARIAN_MCP_URL: "https://librarian.example.test/mcp",
      LIBRARIAN_AGENT_TOKEN: "demo-value-one",
      LIBRARIAN_JOURNAL: "off",
      LIBRARIAN_AUTO_SAVE: "false",
    });
    expect(resolved.configured).toBe(true);
    expect(resolved.origin).toBe("https://librarian.example.test");
    expect(resolved.harness).toBe("aeven");
    expect(resolved.injectPrimer).toBe(true);
    expect(resolved.injectJournal).toBe(false);
    expect(resolved.autoSave).toBe(false);
  });

  it("marks config unconfigured when endpoint or token is missing or non-http(s)", () => {
    const parsed = Config({});
    expect(resolveRuntimeConfig(parsed, {}).configured).toBe(false);
    expect(
      resolveRuntimeConfig(parsed, {
        LIBRARIAN_MCP_URL: "file:///etc/passwd",
        LIBRARIAN_AGENT_TOKEN: "demo-value-two",
      }).configured,
    ).toBe(false);
  });
});

describe("HTTP helpers", () => {
  it("derives server origin only from http(s) URLs", () => {
    expect(deriveServerOrigin("https://lib.example.test:8443/mcp?foo=1#bar")).toBe(
      "https://lib.example.test:8443",
    );
    expect(deriveServerOrigin("http://127.0.0.1:3847/mcp")).toBe("http://127.0.0.1:3847");
    expect(deriveServerOrigin("javascript:alert(1)")).toBeNull();
    expect(deriveServerOrigin("not a url")).toBeNull();
  });

  it("probes /healthz without an Authorization header and refuses redirects", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ status: "ok", capture: { enabled: true }, journal: true }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const health = await probeHealthz("https://lib.example.test", 1_000, fetchMock);
    expect(health).toEqual({
      reachable: true,
      captureEnabled: true,
      journalSupported: true,
    });
    expect(calls[0]?.url).toBe("https://lib.example.test/healthz");
    expect(calls[0]?.init?.redirect).toBe("error");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("authorization")).toBeNull();
  });

  it("fetches /primer.md unauthenticated and /journal.md with Bearer header and redirect:error", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      const u = String(input);
      if (u.endsWith("/primer.md")) return new Response("# Primer\nUse recall.", { status: 200 });
      return new Response("# Journal\n\n## 2026-11-28\nShipped.", { status: 200 });
    });

    const bearer = ["demo", "bearer", "val"].join("-");
    const primer = await fetchPrimer("https://lib.example.test", 1_000, fetchMock);
    const journal = await fetchJournal("https://lib.example.test", bearer, 9_500, 1_000, fetchMock);

    expect(primer).toContain("Use recall.");
    expect(journal).toContain("Shipped.");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBeNull();
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(calls[1]?.url).toBe("https://lib.example.test/journal.md?max_chars=9500");
    expect(new Headers(calls[1]?.init?.headers).get("authorization")).toBe(`Bearer ${bearer}`);
    expect(calls[1]?.init?.redirect).toBe("error");
  });

  it("fails soft on network error and never leaks the bearer token in error output", async () => {
    const bearer = ["secret", "demo", "value", "99"].join("-");
    const fetchMock: typeof fetch = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED using Bearer ${bearer}`);
    });

    const health = await probeHealthz("https://lib.example.test", 500, fetchMock);
    expect(health).toEqual({ reachable: false, captureEnabled: false, journalSupported: false });

    const journal = await fetchJournal("https://lib.example.test", bearer, 9_500, 500, fetchMock);
    expect(journal).toBe("");

    const post = await postTranscript(
      "https://lib.example.test",
      bearer,
      { conv_id: "c1", harness: "aeven", seq: 1, turns: [{ role: "user", text: "hi" }] },
      500,
      fetchMock,
    );
    expect(post.ok).toBe(false);
    expect(post.status).toBe(0);
    expect(JSON.stringify(post)).not.toContain(bearer);
  });
});
