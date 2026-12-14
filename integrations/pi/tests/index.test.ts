import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS } from "../extensions/librarian/commands.js";
import librarian from "../extensions/librarian/index.js";

describe("Pi librarian extension entrypoint (v2)", () => {
  const savedUrl = process.env.LIBRARIAN_MCP_URL;
  const savedToken = process.env.LIBRARIAN_AGENT_TOKEN;

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.LIBRARIAN_MCP_URL;
    else process.env.LIBRARIAN_MCP_URL = savedUrl;
    if (savedToken === undefined) delete process.env.LIBRARIAN_AGENT_TOKEN;
    else process.env.LIBRARIAN_AGENT_TOKEN = savedToken;
  });

  function makeMockPi() {
    const tools: string[] = [];
    const commands: string[] = [];
    const events: string[] = [];
    const notifications: string[] = [];
    const commandHandlers = new Map<
      string,
      (args: string, ctx: { ui: { notify: (msg: string, level: string) => void } }) => Promise<void>
    >();

    const pi = {
      registerTool(def: { name: string }) {
        tools.push(def.name);
      },
      registerCommand(
        name: string,
        def: {
          handler: (
            args: string,
            ctx: { ui: { notify: (msg: string, level: string) => void } },
          ) => Promise<void>;
        },
      ) {
        commands.push(name);
        commandHandlers.set(name, def.handler);
      },
      on(event: string) {
        events.push(event);
      },
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    return { pi, tools, commands, events, notifications, commandHandlers };
  }

  it("stays dormant when unconfigured and registers only /continue and /toggle-private", async () => {
    delete process.env.LIBRARIAN_MCP_URL;
    delete process.env.LIBRARIAN_AGENT_TOKEN;

    const mock = makeMockPi();
    librarian(mock.pi);
    expect(mock.tools).toEqual([]);
    expect(mock.events).toEqual([]);
    expect(mock.commands).toEqual(["continue", "toggle-private"]);

    await mock.commandHandlers.get("continue")!("", {
      ui: { notify: (msg) => mock.notifications.push(msg) },
    });
    expect(mock.notifications[0]).toContain("LIBRARIAN_MCP_URL");
  });

  it("wires the 4 read-only tools, primer hook, capture hook, and /continue + /toggle-private when configured", () => {
    process.env.LIBRARIAN_MCP_URL = "http://127.0.0.1:1/mcp";
    process.env.LIBRARIAN_AGENT_TOKEN = ["pi", "tok", "unit123456"].join("_");

    const mock = makeMockPi();
    librarian(mock.pi);
    expect(mock.tools).toEqual([
      "list_sessions",
      "search_sessions",
      "read_session",
      "query_sessions",
    ]);
    expect(mock.commands).toEqual(["continue", "toggle-private"]);
    expect(mock.events).toEqual(["before_agent_start", "agent_end"]);
    expect(COMMAND_SPECS.map((c) => c.name)).toEqual(["continue", "toggle-private"]);
    expect(COMMAND_SPECS[0].prompt).toContain("list_sessions");
    expect(COMMAND_SPECS[0].prompt).toContain('mode": "resume"');
  });
});
