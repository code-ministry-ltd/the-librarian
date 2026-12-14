import { describe, expect, it, vi } from "vitest";
import { Config, resolveRuntimeConfig } from "../src/config.js";
import { deriveServerOrigin, fetchPrimer, postTranscript, probeHealthz } from "../src/http.js";

describe("Config schema and runtime resolution (v2)", () => {
  it("fills sensible defaults when given an empty config object", () => {
    const parsed = Config({});
    expect(parsed).toMatchObject({
      harness: "cordis",
      timeoutMs: 3_000,
      injectPrimer: false,
      autoSave: true,
      allowPrivateMode: true,
      sectionOrder: 500,
    });
  });

  it("rejects non-positive timeouts or unsupported harness values", () => {
    expect(() => Config({ timeoutMs: 0 })).toThrow();
    expect(() => Config({ harness: "unknown" as never })).toThrow();
  });

  it("falls back to environment variables and respects LIBRARIAN_AUTO_SAVE, LIBRARIAN_ALLOW_PRIVATE_MODE, and LIBRARIAN_MACHINE", () => {
    const parsed = Config({ harness: "aeven", injectPrimer: true });
    const resolved = resolveRuntimeConfig(parsed, {
      LIBRARIAN_MCP_URL: "https://librarian.example.test/mcp",
      LIBRARIAN_AGENT_TOKEN: ["demo", "value", "one"].join("-"),
      LIBRARIAN_AUTO_SAVE: "false",
      LIBRARIAN_ALLOW_PRIVATE_MODE: "false",
      LIBRARIAN_MACHINE: "workstation-1",
    });
    expect(resolved.configured).toBe(true);
    expect(resolved.origin).toBe("https://librarian.example.test");
    expect(resolved.harness).toBe("aeven");
    expect(resolved.machine).toBe("workstation-1");
    expect(resolved.injectPrimer).toBe(true);
    expect(resolved.autoSave).toBe(false);
    expect(resolved.allowPrivateMode).toBe(false);
  });

  it("marks config unconfigured when endpoint or token is missing or non-http(s)", () => {
    const parsed = Config({});
    expect(resolveRuntimeConfig(parsed, {}).configured).toBe(false);
    expect(
      resolveRuntimeConfig(parsed, {
        LIBRARIAN_MCP_URL: "file:///etc/passwd",
        LIBRARIAN_AGENT_TOKEN: ["demo", "value", "two"].join("-"),
      }).configured,
    ).toBe(false);
  });
});

describe("HTTP helpers (v2)", () => {
  it("derives server origin only from http(s) URLs", () => {
    expect(deriveServerOrigin("https://lib.example.test:8443/mcp?foo=1#bar")).toBe(
      "https://lib.example.test:8443",
    );
    expect(deriveServerOrigin("http://127.0.0.1:3847/mcp")).toBe("http://127.0.0.1:3847");
    expect(deriveServerOrigin("javascript:alert(1)")).toBeNull();
    expect(deriveServerOrigin("not a url")).toBeNull();
  });

  it("probes /healthz without an Authorization header (reachability and capture only; the private-mode policy comes from authenticated /shelf/policy), and refuses redirects", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ status: "ok", capture: { enabled: true }, allow_private_mode: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const health = await probeHealthz("https://lib.example.test", 1_000, fetchMock);
    expect(health).toEqual({
      reachable: true,
      captureEnabled: true,
    });
    expect(calls[0]?.url).toBe("https://lib.example.test/healthz");
    expect(calls[0]?.init?.redirect).toBe("error");
    const headers = new Headers(calls[0]?.init?.headers);
    expect(headers.get("authorization")).toBeNull();
  });

  it("fetches /primer.md with Bearer header and redirect:error", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response("# The Librarian Primer\nUse search_sessions.", { status: 200 });
    });

    const bearer = ["demo", "bearer", "val"].join("-");
    const primer = await fetchPrimer("https://lib.example.test", bearer, 1_000, fetchMock);

    expect(primer).toContain("Use search_sessions.");
    expect(new Headers(calls[0]?.init?.headers).get("authorization")).toBe(`Bearer ${bearer}`);
    expect(calls[0]?.init?.redirect).toBe("error");
  });

  it("fails soft on network error and never leaks the bearer token in error output", async () => {
    const bearer = ["secret", "demo", "value", "99"].join("-");
    const fetchMock: typeof fetch = vi.fn(async () => {
      throw new Error(`connect ECONNREFUSED using Bearer ${bearer}`);
    });

    const health = await probeHealthz("https://lib.example.test", 500, fetchMock);
    expect(health).toEqual({ reachable: false, captureEnabled: false });

    const primer = await fetchPrimer("https://lib.example.test", bearer, 500, fetchMock);
    expect(primer).toBe("");

    const post = await postTranscript(
      "https://lib.example.test",
      bearer,
      { conv_id: "c1", harness: "aeven", seq: 1, turns: [{ seq: 1, role: "user", text: "hi" }] },
      500,
      fetchMock,
    );
    expect(post.ok).toBe(false);
    expect(post.status).toBe(0);
    expect(JSON.stringify(post)).not.toContain(bearer);
  });
});
