import { describe, expect, it, vi } from "vitest";
import { Config, resolveRuntimeConfig } from "../src/config.js";
import { buildPromptState, fitJournal, registerPromptSection } from "../src/prompt.js";
import type { CordisPromptSection, CordisSystemPromptService } from "../src/types.js";

describe("fitJournal", () => {
  it("drops oldest ## entries to stay within limit", () => {
    const oldEntry = `## 2026-10-01\n${"a".repeat(300)}`;
    const newEntry = `## 2026-11-28\nShipped Cordis plugin.`;
    const full = `# Journal\n\n${oldEntry}\n\n${newEntry}`;
    const fitted = fitJournal(full, 250);
    expect(fitted.length).toBeLessThanOrEqual(250);
    expect(fitted).toContain("Shipped Cordis plugin.");
    expect(fitted).not.toContain("2026-10-01");
  });
});

describe("buildPromptState and registerPromptSection", () => {
  it("includes awareness, journal, and primer when injectPrimer is true", async () => {
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      if (u.endsWith("/healthz")) {
        return new Response(
          JSON.stringify({ status: "ok", capture: { enabled: true }, journal: true }),
          { status: 200 },
        );
      }
      if (u.endsWith("/primer.md")) {
        return new Response("# The Librarian Primer\nUse recall before guessing.", { status: 200 });
      }
      if (u.includes("/journal.md")) {
        return new Response("# Recent Journal\n\n## 2026-11-28\nBuilt Cordis bridge.", {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    });

    const runtime = resolveRuntimeConfig(Config({ harness: "aeven", injectPrimer: true }), {
      LIBRARIAN_MCP_URL: "https://lib.example.test/mcp",
      LIBRARIAN_AGENT_TOKEN: "demo-prompt-token",
    });

    const state = await buildPromptState(runtime, fetchMock);
    expect(state.health.reachable).toBe(true);
    expect(state.text).toContain("The Librarian is connected");
    expect(state.text).toContain("Use recall before guessing.");
    expect(state.text).toContain("Built Cordis bridge.");
  });

  it("omits primer when injectPrimer is false (deepseek-harness default)", async () => {
    const calls: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (input) => {
      const u = String(input);
      calls.push(u);
      if (u.endsWith("/healthz")) {
        return new Response(
          JSON.stringify({ status: "ok", capture: { enabled: true }, journal: true }),
          { status: 200 },
        );
      }
      return new Response("# Recent Journal\n\n## 2026-11-28\nEntries.", { status: 200 });
    });

    const runtime = resolveRuntimeConfig(
      Config({ harness: "deepseek-harness", injectPrimer: false }),
      {
        LIBRARIAN_MCP_URL: "https://lib.example.test/mcp",
        LIBRARIAN_AGENT_TOKEN: "demo-prompt-token",
      },
    );

    const state = await buildPromptState(runtime, fetchMock);
    expect(calls.some((u) => u.endsWith("/primer.md"))).toBe(false);
    expect(state.text).toContain("The Librarian is connected");
    expect(state.text).toContain("Entries.");
  });

  it("degrades fail-soft when server is unreachable and uses bundled primer fallback if injectPrimer is true", async () => {
    const fetchMock: typeof fetch = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });

    const runtime = resolveRuntimeConfig(Config({ harness: "aeven", injectPrimer: true }), {
      LIBRARIAN_MCP_URL: "https://lib.example.test/mcp",
      LIBRARIAN_AGENT_TOKEN: "demo-prompt-token",
    });

    const state = await buildPromptState(runtime, fetchMock);
    expect(state.health.reachable).toBe(false);
    expect(state.text).toContain("unreachable");
    expect(state.text).toContain("[librarian:private=on]");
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
