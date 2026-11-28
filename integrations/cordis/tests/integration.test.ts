import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import {
  DEFAULT_SHELF,
  INTAKE_ENABLED_KEY,
  JOURNAL_ENABLED_KEY,
  appendEpisode,
  transcriptBufferPath,
  transcriptHarnessMarkerPath,
} from "@librarian/core";
import { createLibrarianServer, type LibrarianServer } from "@librarian/mcp-server";
import yaml from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractProse } from "../src/capture.js";
import * as cordisPlugin from "../src/index.js";
import { PRIVATE_OFF_MARKER, PRIVATE_ON_MARKER } from "../src/private-mode.js";
import type {
  CordisAgent,
  CordisCommandDefinition,
  CordisCommandRuntime,
  CordisPromptSection,
  CordisSession,
  CordisSessionEvent,
  CordisSystemPromptService,
} from "../src/types.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_TOKEN = ["cordis", "live", "agent", "val"].join("-");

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
const runningServers: LibrarianServer[] = [];

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    if (srv) await srv.stop();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startLocalLibrarian(): Promise<{
  server: LibrarianServer;
  dataDir: string;
  mcpUrl: string;
}> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-cordis-e2e-"));
  cleanupDirs.push(dataDir);
  const server = createLibrarianServer({
    dataDir,
    secretKey: null,
    host: "127.0.0.1",
    port: 0,
    trpcHost: "127.0.0.1",
    trpcPort: 0,
    adminToken: "",
    agentToken: TEST_TOKEN,
    agentTokenMap: new Map(),
    allowedOrigins: [],
    allowNoAuth: false,
    maxBodyBytes: 1024 * 1024,
    backupTickMs: 0,
    intakePollMs: 0,
    groomingPollMs: 0,
    transcriptSweepTickMs: 0,
  });
  runningServers.push(server);
  server.store.setSetting(INTAKE_ENABLED_KEY, "true");
  server.store.setSetting(JOURNAL_ENABLED_KEY, "true");
  appendEpisode(server.store.systemJournal(DEFAULT_SHELF), "2026-11-28", {
    key: "cordis-c1#s1",
    time: "12:00",
    harness: "aeven",
    project: "demo-repo",
    bullets: ["Verified Cordis plugin journal injection."],
  });

  server.start();
  const port = await new Promise<number>((resolve, reject) => {
    const pub = server.internals.publicServer;
    if (pub.listening) {
      resolve((pub.address() as AddressInfo).port);
      return;
    }
    pub.once("listening", () => resolve((pub.address() as AddressInfo).port));
    pub.once("error", reject);
  });
  return { server, dataDir, mcpUrl: `http://127.0.0.1:${port}/mcp` };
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

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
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
    expect(mcpRow?.disabled).toEqual({ __js: "!process.env.LIBRARIAN_MCP_URL" });
    expect((mcpRow?.config as Record<string, unknown>)?.serverName).toBe("librarian");
    expect((mcpRow?.config as Record<string, unknown>)?.transport).toBe("streamable-http");
    expect((mcpRow?.config as Record<string, unknown>)?.failOnStartupError).toBe(false);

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
    expect(mcpRow?.disabled).toEqual({ __js: "!process.env.LIBRARIAN_MCP_URL" });
    expect((mcpRow?.config as Record<string, unknown>)?.serverName).toBe("librarian");
    expect((mcpRow?.config as Record<string, unknown>)?.transport).toBe("streamable-http");
    expect((mcpRow?.config as Record<string, unknown>)?.failOnStartupError).toBe(false);

    expect(pluginRow?.name).toBe("@the-librarian/cordis-plugin");
    expect((pluginRow?.config as Record<string, unknown>)?.harness).toBe("deepseek-harness");
    expect((pluginRow?.config as Record<string, unknown>)?.injectPrimer).toBe(false);
  });
});

describe("Cordis plugin live integration against local Librarian server", () => {
  it("injects awareness, primer, and journal, ships non-private turns, suppresses private turns, and honours session/rewind", async () => {
    const { dataDir, mcpUrl } = await startLocalLibrarian();
    const { ctx, sections, commands, emitSessionEvent, emitSessionDisposed } = createCordisHost();

    const fiber = ctx.plugin(cordisPlugin, {
      harness: "aeven",
      endpoint: mcpUrl,
      token: TEST_TOKEN,
      injectPrimer: true,
      injectJournal: true,
      autoSave: true,
    });

    const getPromptText = () => {
      const sec = sections.get("the-librarian");
      if (!sec) return "";
      return typeof sec.text === "function" ? sec.text({}) : sec.text;
    };

    await waitFor(() => getPromptText().includes("The Librarian is connected"));
    expect(getPromptText()).toContain("Verified Cordis plugin journal injection.");
    expect(getPromptText()).toContain("recall");

    const session: CordisSession = { id: "cordis-live-sess-1", header: { cwd: PACKAGE_ROOT } };
    const agent: CordisAgent = {
      session,
      followup: vi.fn(),
      inject: vi.fn(),
    };

    // Turn 1: public turn with a rewound draft message that must be dropped.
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
        content: [{ type: "text", text: "We decided to use Cordis dual patches." }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 4,
      type: "assistant/message",
      data: {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "thinking", text: "hidden chain of thought" },
            { type: "text", text: "Agreed, one npm package serves both harnesses." },
          ],
        },
      },
    });
    emitSessionEvent(session, {
      seq: 5,
      type: "turn/end",
      data: { turn: 1, reason: { kind: "complete" } },
    });

    const bufPath = transcriptBufferPath(dataDir, "cordis-live-sess-1");
    await waitFor(() => fs.existsSync(bufPath));
    const afterTurn1 = fs.readFileSync(bufPath, "utf8");
    expect(afterTurn1).toContain("We decided to use Cordis dual patches.");
    expect(afterTurn1).toContain("Agreed, one npm package serves both harnesses.");
    expect(afterTurn1).not.toContain("Draft that gets rewound");
    expect(afterTurn1).not.toContain("hidden chain of thought");
    expect(
      JSON.parse(
        fs.readFileSync(transcriptHarnessMarkerPath(dataDir, "cordis-live-sess-1"), "utf8"),
      ),
    ).toEqual({ harness: "aeven", project: "the-librarian" });

    // Toggle private mode ON via /toggle-private -> Turn 2 must NEVER land.
    const toggleCmd = commands.get("toggle-private");
    expect(toggleCmd).toBeDefined();
    await toggleCmd!.handler({
      commandId: "cmd-priv-on",
      agent,
      rawInput: "",
      attachments: [],
      signal: new AbortController().signal,
    });

    emitSessionEvent(session, { seq: 6, type: "turn/start", data: { turn: 2 } });
    emitSessionEvent(session, {
      seq: 7,
      type: "user/message",
      data: {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "SUPER_PRIVATE_SALARY_DISCUSSION" }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 8,
      type: "assistant/message",
      data: {
        turn: 2,
        step: 1,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Kept strictly private." }],
        },
      },
    });
    emitSessionEvent(session, {
      seq: 9,
      type: "turn/end",
      data: { turn: 2, reason: { kind: "complete" } },
    });

    // Inline marker off + Turn 3 resumes public capture without leaking Turn 2.
    emitSessionEvent(session, { seq: 10, type: "turn/start", data: { turn: 3 } });
    emitSessionEvent(session, {
      seq: 11,
      type: "user/message",
      data: {
        id: "m4",
        role: "user",
        content: [{ type: "text", text: `Back on the record ${PRIVATE_OFF_MARKER}` }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 12,
      type: "turn/end",
      data: { turn: 3, reason: { kind: "complete" } },
    });

    emitSessionEvent(session, { seq: 13, type: "turn/start", data: { turn: 4 } });
    emitSessionEvent(session, {
      seq: 14,
      type: "user/message",
      data: {
        id: "m5",
        role: "user",
        content: [{ type: "text", text: `Turn 4 mentions ${PRIVATE_ON_MARKER} mid-sentence` }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 15,
      type: "turn/end",
      data: { turn: 4, reason: { kind: "complete" } },
    });

    // Turn 5 after toggling back off lands cleanly.
    await toggleCmd!.handler({
      commandId: "cmd-priv-off",
      agent,
      rawInput: "",
      attachments: [],
      signal: new AbortController().signal,
    });
    emitSessionEvent(session, { seq: 16, type: "turn/start", data: { turn: 5 } });
    emitSessionEvent(session, {
      seq: 17,
      type: "user/message",
      data: {
        id: "m6",
        role: "user",
        content: [{ type: "text", text: "Public turn after resume." }],
        source: { kind: "user" },
      },
    });
    emitSessionEvent(session, {
      seq: 18,
      type: "turn/end",
      data: { turn: 5, reason: { kind: "complete" } },
    });

    await waitFor(() => fs.readFileSync(bufPath, "utf8").includes("Public turn after resume."));
    const finalBuf = fs.readFileSync(bufPath, "utf8");
    expect(finalBuf).not.toContain("SUPER_PRIVATE_SALARY_DISCUSSION");
    expect(finalBuf).not.toContain("Kept strictly private.");
    expect(finalBuf).not.toContain("Turn 4 mentions");

    emitSessionDisposed(session);
    await fiber.dispose();
  });

  it("boots fail-soft on a headless Cordis context (no commands) when unconfigured or unreachable", async () => {
    const { ctx, sections, emitSessionEvent } = createCordisHost({ withCommands: false });
    const fiber = ctx.plugin(cordisPlugin, {
      harness: "deepseek-harness",
      endpoint: "http://127.0.0.1:1/mcp",
      token: TEST_TOKEN,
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
