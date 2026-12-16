import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Config, resolveRuntimeConfig } from "../src/config.js";
import { buildPromptState, cachedPolicy, registerPromptSection } from "../src/prompt.js";
import { configEnv } from "./config-env.js";

const tempDirs: string[] = [];
function tempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cordis-policy-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
import type { CordisPromptSection, CordisSystemPromptService } from "../src/types.js";

describe("buildPromptState and registerPromptSection (v2 — zero journal)", () => {
  it("includes awareness and authenticated primer when injectPrimer is true and NEVER requests /journal.md", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const u = String(input);
      calls.push({ url: u, auth: new Headers(init?.headers).get("authorization") });
      if (u.endsWith("/healthz")) {
        return new Response(JSON.stringify({ status: "ok", allow_private_mode: true }), {
          status: 200,
        });
      }
      if (u.endsWith("/primer.md")) {
        return new Response("# The Librarian Primer\nUse search_sessions and read_session.", {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const token = ["demo", "prompt", "val"].join("-");
    const runtime = resolveRuntimeConfig(Config({ harness: "aeven", injectPrimer: true }), {
      ...configEnv({ mcpUrl: "https://lib.example.test/mcp", token: token }),
    });

    const state = await buildPromptState(runtime, fetchMock, tempDataDir());
    expect(state.health.reachable).toBe(true);
    expect(state.text).toContain("The Librarian is connected");
    expect(state.text).toContain("Use search_sessions and read_session.");
    expect(calls.some((c) => c.url.includes("journal"))).toBe(false);
    const primerCall = calls.find((c) => c.url.endsWith("/primer.md"));
    expect(primerCall?.auth).toBe(`Bearer ${token}`);
  });

  it("reads the authenticated shelf policy and adds the org private-mode banner when disabled", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const u = String(input);
      calls.push({ url: u, auth: new Headers(init?.headers).get("authorization") });
      if (u.endsWith("/healthz"))
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (u.endsWith("/shelf/policy")) {
        return new Response(
          JSON.stringify({ shelf: { kind: "org", name: "Acme" }, allow_private_mode: false }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });
    const token = ["demo", "policy", "val"].join("-");
    const runtime = resolveRuntimeConfig(Config({ harness: "aeven", injectPrimer: false }), {
      ...configEnv({ mcpUrl: "https://lib.example.test/mcp", token: token }),
    });

    const dataDir = tempDataDir();
    const state = await buildPromptState(runtime, fetchMock, dataDir);
    expect(state.policy).toEqual({ allowPrivateMode: false, orgName: "Acme", source: "org" });
    expect(state.text).toContain("private mode is disabled by your organisation (Acme)");
    expect(state.text).toContain("has not allowed private mode");
    expect(calls.find((c) => c.url.endsWith("/shelf/policy"))?.auth).toBe(`Bearer ${token}`);

    // Startup and offline: the cached org policy is used synchronously and still refuses.
    expect(cachedPolicy(runtime, dataDir).allowPrivateMode).toBe(false);
    const offline = await buildPromptState(
      runtime,
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
      dataDir,
    );
    expect(offline.policy.allowPrivateMode).toBe(false);
    expect(offline.text).toContain("has not allowed private mode");
  });

  it("omits primer when injectPrimer is false (deepseek-harness default)", async () => {
    const calls: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      calls.push(u);
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    });

    const runtime = resolveRuntimeConfig(
      Config({ harness: "deepseek-harness", injectPrimer: false }),
      {
        ...configEnv({
          mcpUrl: "https://lib.example.test/mcp",
          token: ["demo", "prompt", "val"].join("-"),
        }),
      },
    );

    const state = await buildPromptState(runtime, fetchMock, tempDataDir());
    expect(calls.some((u) => u.endsWith("/primer.md"))).toBe(false);
    expect(calls.some((u) => u.includes("journal"))).toBe(false);
    expect(state.text).toContain("The Librarian is connected");
  });

  it("degrades fail-soft when server is unreachable and uses bundled v2 primer fallback if injectPrimer is true", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    const runtime = resolveRuntimeConfig(Config({ harness: "aeven", injectPrimer: true }), {
      ...configEnv({
        mcpUrl: "https://lib.example.test/mcp",
        token: ["demo", "prompt", "val"].join("-"),
      }),
    });

    const state = await buildPromptState(runtime, fetchMock, tempDataDir());
    expect(state.health.reachable).toBe(false);
    expect(state.text).toContain("unreachable");
    expect(state.text).toContain("list_sessions");
    expect(state.text).toContain("search_sessions");
    expect(state.text).toContain("read_session");
    expect(state.text).toContain("query_sessions");
    expect(state.text).not.toContain("flag_memory");
  });

  it("registers a non-interpolated section on ctx.systemPrompt and returns empty text when unconfigured", () => {
    const sections: CordisPromptSection[] = [];
    const systemPrompt: CordisSystemPromptService = {
      section(s) {
        sections.push(s);
        return () => {};
      },
    };
    const runtime = resolveRuntimeConfig(Config({ sectionOrder: 420 }), {});
    registerPromptSection(systemPrompt, runtime, () => "");

    expect(sections).toHaveLength(1);
    expect(sections[0]?.name).toBe("the-librarian");
    expect(sections[0]?.order).toBe(420);
    expect(sections[0]?.interpolate).toBe(false);
    const fn = sections[0]?.text;
    expect(typeof fn === "function" ? fn({}) : fn).toBe("");
  });
});
