import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import yaml from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCaptureController, extractProse } from "../src/capture.js";
import { Config, resolveRuntimeConfig } from "../src/config.js";
import * as cordisPlugin from "../src/index.js";
import { PrivateModeRegistry } from "../src/private-mode.js";
import type {
  CordisAgent,
  CordisCommandDefinition,
  CordisCommandRuntime,
  CordisPromptSection,
  CordisSession,
  CordisSessionEvent,
  CordisSystemPromptService,
} from "../src/types.js";
const PRIVATE_OFF_MARKER = "[librarian:private=off]",
  PRIVATE_ON_MARKER = "[librarian:private=on]";
import { configEnv } from "./config-env.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Custom js-yaml schema accepting Aeven / DSH `!!js` tagged scalars so we can
// parse and validate both bundle patches with strict structural assertions.
const jsTagType = new yaml.Type("!js", {
  kind: "scalar",
  construct: (data: string) => ({ __js: data }),
});
const jsDoubleBangType = new yaml.Type("tag:yaml.org,2002:js", {
  kind: "scalar",
  construct: (data: string) => ({ __js: data }),
});
const CORDIS_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([jsTagType, jsDoubleBangType]);

const cleanupDirs: string[] = [];
const runningServers: RunningLibrarianServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    if (srv) await srv.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startLocalLibrarian(): Promise<{
  server: RunningLibrarianServer;
  dataDir: string;
  mcpUrl: string;
  token: string;
}> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-cordis-v2-"));
  cleanupDirs.push(dataDir);
  vi.stubEnv("XDG_STATE_HOME", dataDir);
  const server = await startLibrarianServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    maintenanceIntervalMs: 0,
  });
  runningServers.push(server);
  const token = server.configStore.getConfig().adminToken;
  return { server, dataDir, mcpUrl: `${server.url}/mcp`, token };
}

function createCordisHost(opts: { withCommands?: boolean } = {}) {
  const ctx = new Context();
  const sections = new Map<string, CordisPromptSection>();
  const commands = new Map<string, CordisCommandDefinition>();

  const systemPrompt: CordisSystemPromptService = {
    section(sec) {
      sections.set(sec.name, sec);
      return () => sections.delete(sec.name);
    },
  };
  ctx.provide("systemPrompt", systemPrompt);

  if (opts.withCommands !== false) {
    const commandRuntime: CordisCommandRuntime = {
      register(def) {
        commands.set(def.name, def);
        return () => commands.delete(def.name);
      },
    };
    ctx.provide("commands", commandRuntime);
  }

  const emitSessionEvent = (session: CordisSession, event: CordisSessionEvent) => {
    (ctx as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
      "session/event",
      session,
      event,
    );
  };
  const emitSessionDisposed = (session: CordisSession) => {
    (ctx as unknown as { emit: (ev: string, ...args: unknown[]) => void }).emit(
      "session/disposed",
      session,
    );
  };

  return { ctx, sections, commands, emitSessionEvent, emitSessionDisposed };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("extractProse", () => {
  it("keeps only text blocks and strips thinking and tool blocks", () => {
    expect(
      extractProse([
        { type: "thinking", text: "internal scratchpad" },
        { type: "tool_call", text: "ls -la" },
        { type: "text", text: "First paragraph." },
        { type: "text", text: "Second paragraph." },
      ]),
    ).toBe("First paragraph.\nSecond paragraph.");
  });
});

/**
 * Evaluate the patch's `!!js` MCP-row values the way the harness does (an expression with the
 * `process` global), against a given environment, and check they come from client.json alone.
 */
function expectMcpRowReadsClientJson(mcpRow: Record<string, unknown> | undefined): void {
  const config = mcpRow?.config as { url: { __js: string }; headers: Record<string, unknown> };
  const evaluate = (js: unknown, env: Record<string, string>): unknown =>
    new Function("process", `return (${(js as { __js: string }).__js});`)({
      env,
      getBuiltinModule: (id: string) => process.getBuiltinModule(id),
    });
  const oneX = {
    LIBRARIAN_MCP_URL: "https://one-x.example/mcp",
    LIBRARIAN_AGENT_TOKEN: ["one", "x", "val"].join("-"),
  };
  const token = ["two", "x", "val"].join("-");
  const withFile = {
    ...configEnv({ mcpUrl: "https://two-x.example/mcp", token }),
    ...oneX,
  };
  expect(evaluate(mcpRow?.disabled, withFile)).toBe(false);
  expect(evaluate(config.url, withFile)).toBe("https://two-x.example/mcp");
  expect(evaluate(config.headers.Authorization, withFile)).toBe(`Bearer ${token}`);

  const noFile = { LIBRARIAN_CONFIG: path.join(os.tmpdir(), "no-such-librarian.json"), ...oneX };
  expect(evaluate(mcpRow?.disabled, noFile)).toBe(true);
  expect(evaluate(config.headers.Authorization, noFile)).toBe("");

  // A file with a URL but no token mounts nothing (no unauthenticated MCP client).
  const noToken = configEnv({ mcpUrl: "https://two-x.example/mcp", token: "  " });
  expect(evaluate(mcpRow?.disabled, noToken)).toBe(true);
}

describe("dual bundle patches (cordis.avn.patch.yml & cordis.dsh.patch.yml)", () => {
  it("wires @aeven/mcp-client + aeven harness with injectPrimer:true in cordis.avn.patch.yml", () => {
    const raw = fs.readFileSync(path.join(PACKAGE_ROOT, "cordis.avn.patch.yml"), "utf8");
    const parsed = yaml.load(raw, { schema: CORDIS_YAML_SCHEMA }) as Array<{
      insert?: Array<Record<string, unknown>>;
    }>;
    expect(Array.isArray(parsed)).toBe(true);
    const rows = parsed[0]?.insert ?? [];
    const mcpRow = rows.find((r) => r.id === "mcp-librarian");
    const pluginRow = rows.find((r) => r.id === "the-librarian");

    expect(mcpRow?.name).toBe("@aeven/mcp-client");
    expectMcpRowReadsClientJson(mcpRow);
    const mcpCfg = mcpRow?.config as Record<string, unknown>;
    expect(mcpCfg?.serverName).toBe("librarian");
    expect(mcpCfg?.transport).toBe("streamable-http");
    expect(mcpCfg?.failOnStartupError).toBe(false);
    expect((mcpCfg?.headers as Record<string, unknown>)?.["X-Librarian-Harness"]).toBe("aeven");

    expect(pluginRow?.name).toBe("@the-librarian/cordis-plugin");
    expect((pluginRow?.config as Record<string, unknown>)?.harness).toBe("aeven");
    expect((pluginRow?.config as Record<string, unknown>)?.injectPrimer).toBe(true);
  });

  it("wires @deepseek-ai/dsh-mcp-client + deepseek-harness with injectPrimer:false in cordis.dsh.patch.yml", () => {
    const raw = fs.readFileSync(path.join(PACKAGE_ROOT, "cordis.dsh.patch.yml"), "utf8");
    const parsed = yaml.load(raw, { schema: CORDIS_YAML_SCHEMA }) as Array<{
      insert?: Array<Record<string, unknown>>;
    }>;
    expect(Array.isArray(parsed)).toBe(true);
    const rows = parsed[0]?.insert ?? [];
    const mcpRow = rows.find((r) => r.id === "mcp-librarian");
    const pluginRow = rows.find((r) => r.id === "the-librarian");

    expect(mcpRow?.name).toBe("@deepseek-ai/dsh-mcp-client");
    expectMcpRowReadsClientJson(mcpRow);
    const mcpCfg = mcpRow?.config as Record<string, unknown>;
    expect(mcpCfg?.serverName).toBe("librarian");
    expect(mcpCfg?.transport).toBe("streamable-http");
    expect(mcpCfg?.failOnStartupError).toBe(false);
    expect((mcpCfg?.headers as Record<string, unknown>)?.["X-Librarian-Harness"]).toBe(
      "deepseek-harness",
    );

    expect(pluginRow?.name).toBe("@the-librarian/cordis-plugin");
    expect((pluginRow?.config as Record<string, unknown>)?.harness).toBe("deepseek-harness");
    expect((pluginRow?.config as Record<string, unknown>)?.injectPrimer).toBe(false);
  });
});

describe("Cordis plugin live integration against real v2 server-node (Layer 3)", () => {
  it("injects v2 primer (zero journal), captures turns + failed tool breadcrumbs + usage, redacts secrets, strips private turns on wire, and honours session/rewind", async () => {
    const { server, mcpUrl, token } = await startLocalLibrarian();
    const { ctx, sections, commands, emitSessionEvent, emitSessionDisposed } = createCordisHost();

    const fiber = ctx.plugin(cordisPlugin, {
      harness: "aeven",
      endpoint: mcpUrl,
      token,
      machine: "cordis-box",
      injectPrimer: true,
      autoSave: true,
    });

    const getPromptText = () => {
      const sec = sections.get("the-librarian");
      if (!sec) return "";
      return typeof sec.text === "function" ? sec.text({}) : sec.text;
    };

    await waitFor(() => getPromptText().includes("The Librarian is connected"));
    expect(getPromptText()).toContain("search_sessions");
    expect(getPromptText()).toContain("read_session");
    expect(getPromptText()).not.toContain("flag_memory");

    const fakeSecret = ["sk", "proj", "cordistestsecret9876543210"].join("-");
    const session: CordisSession = { id: "cordis-live-v2-1", header: { cwd: PACKAGE_ROOT } };
    const agent: CordisAgent = {
      session,
      followup: vi.fn(),
      inject: vi.fn(),
    };

    // Turn 1: rewound draft dropped, secret redacted, failed tool breadcrumb + usage captured.
    emitSessionEvent(session, { seq: 0, type: "turn/start", data: { turn: 1 } });
    emitSessionEvent(session, {
      seq: 1,
      type: "user/message",
      data: {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Draft that gets rewound" }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, { seq: 2, type: "session/rewind", data: { seq: 1 } });
    emitSessionEvent(session, {
      seq: 3,
      type: "user/message",
      data: {
        id: "m2",
        role: "user",
        content: [{ type: "text", text: `Deploy with ${fakeSecret} on Cordis.` }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 4,
      type: "assistant/message",
      data: {
        turn: 1,
        step: 1,
        model: "deepseek-reasoner",
        provider: "deepseek",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "hidden chain of thought" },
            { type: "text", text: "Running migration script." },
            { type: "tool_use", id: "tc-1", name: "bash", input: { command: "pnpm migrate" } },
          ],
          usage: {
            prompt_tokens: 1500,
            prompt_tokens_details: { cached_tokens: 1000 },
            completion_tokens: 200,
            completion_tokens_details: { reasoning_tokens: 50 },
          },
        },
      },
    });
    emitSessionEvent(session, {
      seq: 5,
      type: "tool/result",
      data: {
        tool_use_id: "tc-1",
        is_error: true,
        error: "Error: SQLITE_BUSY database is locked",
      },
    });
    emitSessionEvent(session, {
      seq: 6,
      type: "turn/end",
      data: { turn: 1, reason: { kind: "complete" } },
    });

    const authHeaders = { authorization: `Bearer ${token}` };
    const fetchSession = async () => {
      const res = await fetch(
        `${server.url}/api/sessions/aeven:cordis-box:cordis-live-v2-1?mode=window&limit=50`,
        {
          headers: authHeaders,
        },
      );
      if (!res.ok) return null;
      return (await res.json()) as {
        session: { harness: string; project: string; machine: string };
        turns: Array<{
          role: string;
          text: string;
          tool_name: string | null;
          tool_ok: number | null;
        }>;
      };
    };

    const waitForSession = async (
      predicate: (data: NonNullable<Awaited<ReturnType<typeof fetchSession>>>) => boolean,
    ): Promise<NonNullable<Awaited<ReturnType<typeof fetchSession>>>> => {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const data = await fetchSession();
        if (data && predicate(data)) return data;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error("Timed out waiting for captured session");
    };

    const t1Data = await waitForSession((d) => d.turns.length >= 3);

    expect(t1Data.session).toMatchObject({
      harness: "aeven",
      project: "the-librarian",
      machine: "cordis-box",
    });

    const t1Rows = t1Data.turns;
    const joinedT1 = t1Rows.map((r) => r.text).join("\n");
    expect(joinedT1).toContain("[REDACTED:");
    expect(joinedT1).not.toContain(fakeSecret);
    expect(joinedT1).not.toContain("Draft that gets rewound");
    expect(joinedT1).not.toContain("hidden chain of thought");
    const toolRow = t1Rows.find((r) => r.role === "tool");
    expect(toolRow?.tool_name).toBe("bash");
    expect(toolRow?.tool_ok).toBe(0);
    expect(toolRow?.text).toContain("SQLITE_BUSY");

    // Toggle private mode ON via /librarian-private -> Turn 2 prose stripped, anonymous usage captured.
    const toggleCmd = commands.get("librarian-private");
    expect(toggleCmd).toBeDefined();
    await toggleCmd!.handler({
      commandId: "cmd-priv-on",
      agent,
      rawInput: "",
      attachments: [],
      signal: new AbortController().signal,
    });

    emitSessionEvent(session, { seq: 7, type: "turn/start", data: { turn: 2 } });
    emitSessionEvent(session, {
      seq: 8,
      type: "user/message",
      data: {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "SUPER_PRIVATE_SALARY_DISCUSSION" }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 9,
      type: "assistant/message",
      data: {
        turn: 2,
        model: "deepseek-chat",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Kept strictly private." }],
          usage: { prompt_tokens: 900, completion_tokens: 80 },
        },
      },
    });
    emitSessionEvent(session, {
      seq: 10,
      type: "turn/end",
      data: { turn: 2, reason: { kind: "complete" } },
    });

    // Even a literal marker cannot change private mode.
    emitSessionEvent(session, { seq: 11, type: "turn/start", data: { turn: 3 } });
    emitSessionEvent(session, {
      seq: 12,
      type: "user/message",
      data: {
        id: "m4",
        role: "user",
        content: [{ type: "text", text: `Back on the record ${PRIVATE_OFF_MARKER}` }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, { seq: 13, type: "turn/end", data: { turn: 3 } });

    await toggleCmd!.handler({
      commandId: "off",
      agent,
      rawInput: "",
      attachments: [],
      signal: new AbortController().signal,
    });
    emitSessionEvent(session, { seq: 14, type: "turn/start", data: { turn: 4 } });
    emitSessionEvent(session, {
      seq: 15,
      type: "user/message",
      data: {
        id: "m5",
        role: "user",
        content: [{ type: "text", text: "Public turn after resume." }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, { seq: 16, type: "turn/end", data: { turn: 4 } });

    let finalData: Awaited<ReturnType<typeof fetchSession>> = null;
    {
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        finalData = await fetchSession();
        if (finalData?.turns.some((r) => r.text.includes("Public turn after resume."))) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    const allText = (finalData?.turns ?? []).map((r) => r.text).join("\n");
    expect(allText).toContain("Public turn after resume.");
    expect(allText).not.toContain("SUPER_PRIVATE_SALARY_DISCUSSION");
    expect(allText).not.toContain("Kept strictly private.");
    expect(allText).not.toContain(PRIVATE_OFF_MARKER);

    // Verify public + anonymous private usage rows via the analytics API!
    const month = new Date().toISOString().slice(0, 7);
    const usageRes = (await (
      await fetch(`${server.url}/api/analytics/usage?month=${month}`, { headers: authHeaders })
    ).json()) as {
      overview: {
        input_uncached: number;
        cache_read: number;
        output: number;
        reasoning: number;
        private_calls: number;
      };
    };
    expect(usageRes.overview).toMatchObject({
      input_uncached: 1400, // 500 public + 900 private
      cache_read: 1000,
      output: 230, // 150 visible public + 80 private
      reasoning: 50,
      private_calls: 1,
    });

    emitSessionDisposed(session);
    await fiber.dispose();
  });

  it("strips real session_id and prose on the wire during private mode and respects .librarianignore", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-cordis-ignore-"));
    cleanupDirs.push(workDir);
    const ignoredRepo = path.join(workDir, "secret-repo");
    fs.mkdirSync(path.join(ignoredRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(ignoredRepo, ".librarianignore"), "*\n");

    const sent: string[] = [];
    const fetchSpy: typeof fetch = vi.fn(async (_url, init) => {
      sent.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const runtime = resolveRuntimeConfig(
      Config({
        harness: "cordis",
        endpoint: "http://127.0.0.1:3847/mcp",
        token: ["wire", "spy", "val"].join("-"),
        machine: "spy-box",
      }),
      {},
    );
    const priv = new PrivateModeRegistry();
    const ctrl = createCaptureController(runtime, priv, () => true, fetchSpy);

    // 1. Ignored project -> zero wire traffic.
    const ignoredSession: CordisSession = { id: "ignored-sess", header: { cwd: ignoredRepo } };
    ctrl.onSessionEvent(ignoredSession, { seq: 0, type: "turn/start" });
    ctrl.onSessionEvent(ignoredSession, {
      seq: 1,
      type: "user/message",
      data: { content: [{ type: "text", text: "Should never ship" }], source: { kind: "user" } },
    });
    ctrl.onSessionEvent(ignoredSession, { seq: 2, type: "turn/end" });

    // 2. Private-only session -> wire payload contains ONLY anonymous usage, zero session_id or prose.
    const privSession: CordisSession = { id: "ultra-secret-session-id-99" };
    vi.stubEnv("XDG_STATE_HOME", workDir);
    priv.toggle(privSession.id);
    ctrl.onSessionEvent(privSession, { seq: 0, type: "turn/start" });
    ctrl.onSessionEvent(privSession, {
      seq: 1,
      type: "user/message",
      data: {
        content: [{ type: "text", text: `${PRIVATE_ON_MARKER} Private payroll memo` }],
        source: { kind: "user" },
      },
    });
    ctrl.onSessionEvent(privSession, {
      seq: 2,
      type: "assistant/message",
      data: {
        model: "deepseek-chat",
        message: {
          content: [{ type: "text", text: "Private reply" }],
          usage: { input_tokens: 120, output_tokens: 30 },
        },
      },
    });
    ctrl.onSessionEvent(privSession, { seq: 3, type: "turn/end" });
    ctrl.onSessionDisposed(privSession);

    await waitFor(() => sent.length === 1);
    expect(sent[0]).not.toContain("ultra-secret-session-id-99");
    expect(sent[0]).not.toContain("Private payroll memo");
    expect(sent[0]).not.toContain("Private reply");
    expect(sent[0]).not.toContain("Should never ship");
    expect(JSON.parse(sent[0]!)).toMatchObject({ is_private: true, turns: [] });
    ctrl.dispose();
  });

  it("captures session/compact markers and honours allowPrivateMode=false org compliance", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchSpy: typeof fetch = vi.fn(async (_url, init) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const runtime = resolveRuntimeConfig(
      Config({
        harness: "cordis",
        endpoint: "http://127.0.0.1:3847/mcp",
        token: ["comp", "spy", "val"].join("-"),
        machine: "audit-box",
      }),
      {},
    );
    const priv = new PrivateModeRegistry();
    const ctrl = createCaptureController(runtime, priv, () => false, fetchSpy);
    const sess: CordisSession = { id: "cordis-audit-1" };

    ctrl.onSessionEvent(sess, { seq: 0, type: "turn/start" });
    ctrl.onSessionEvent(sess, {
      seq: 1,
      type: "user/message",
      data: {
        content: [{ type: "text", text: `${PRIVATE_ON_MARKER} Audited discussion` }],
        source: { kind: "user" },
      },
    });
    ctrl.onSessionEvent(sess, {
      seq: 2,
      type: "session/compact",
      data: { summary: "Compacted audit history." },
    });
    ctrl.onSessionEvent(sess, { seq: 3, type: "turn/end" });
    ctrl.onSessionDisposed(sess);

    await waitFor(() => sent.length === 2);
    expect(sent[0]).toMatchObject({
      conv_id: "cordis-audit-1",
      turns: [
        { seq: 1, role: "user", text: `${PRIVATE_ON_MARKER} Audited discussion` },
        { seq: 2, role: "compaction", text: "Context compacted." },
      ],
    });
    expect(sent[1]).toMatchObject({ conv_id: "cordis-audit-1", ended: true });
    ctrl.dispose();
  });

  it("boots fail-soft on a headless Cordis context (no commands) when unreachable", async () => {
    const { ctx, sections, emitSessionEvent } = createCordisHost({ withCommands: false });
    const fiber = ctx.plugin(cordisPlugin, {
      harness: "deepseek-harness",
      endpoint: "http://127.0.0.1:1/mcp",
      token: ["cordis", "offline", "val"].join("-"),
      timeoutMs: 250,
    });

    const session: CordisSession = { id: "offline-sess" };
    expect(() => {
      emitSessionEvent(session, { seq: 0, type: "turn/start", data: { turn: 1 } });
      emitSessionEvent(session, {
        seq: 1,
        type: "user/message",
        data: {
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "Hello offline" }],
          source: { kind: "user" },
        },
      });
      emitSessionEvent(session, {
        seq: 2,
        type: "turn/end",
        data: { turn: 1, reason: { kind: "complete" } },
      });
    }).not.toThrow();

    await waitFor(() => sections.has("the-librarian"));
    await fiber.dispose();
  });
});
