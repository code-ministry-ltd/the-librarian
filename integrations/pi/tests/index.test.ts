import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOCAL_PRIVATE_MODE_REFUSAL,
  PRIVATE_MODE_REFUSAL,
} from "../extensions/librarian/capture-helpers.mjs";
import { COMMAND_SPECS, registerCommands } from "../extensions/librarian/commands.js";
import librarian from "../extensions/librarian/index.js";

describe("Pi librarian extension entrypoint (v2)", () => {
  const saved = {
    LIBRARIAN_CONFIG: process.env.LIBRARIAN_CONFIG,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  let tmp = "";
  let configFile = "";

  beforeEach(() => {
    // Never read or write the real client.json or state folder of the machine running the tests.
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-index-"));
    configFile = path.join(tmp, "client.json");
    process.env.LIBRARIAN_CONFIG = configFile;
    process.env.XDG_STATE_HOME = path.join(tmp, "state");
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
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
    const mock = makeMockPi();
    librarian(mock.pi);
    expect(mock.tools).toEqual([]);
    expect(mock.events).toEqual([]);
    expect(mock.commands).toEqual(["continue", "toggle-private"]);

    await mock.commandHandlers.get("continue")!("", {
      ui: { notify: (msg) => mock.notifications.push(msg) },
    });
    expect(mock.notifications[0]).toContain("install --harnesses pi");
  });

  it("wires the 4 read-only tools, primer hook, capture hook, and /continue + /toggle-private when configured", () => {
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        mcpUrl: "http://127.0.0.1:1/mcp",
        token: ["pi", "tok", "unit123456"].join("_"),
      }),
    );

    const mock = makeMockPi();
    librarian(mock.pi);
    expect(mock.tools).toEqual([
      "list_sessions",
      "search_sessions",
      "read_session",
      "query_sessions",
    ]);
    expect(mock.commands).toEqual(["continue", "toggle-private"]);
    expect(mock.events).toEqual(["before_agent_start", "session_compact", "agent_end"]);
    expect(COMMAND_SPECS.map((c) => c.name)).toEqual(["continue", "toggle-private"]);
    expect(COMMAND_SPECS[0].prompt).toContain("list_sessions");
    expect(COMMAND_SPECS[0].prompt).toContain('mode": "resume"');
  });

  it("refuses /toggle-private with the org message (and sends no marker prompt) when the shelf disallows private mode", async () => {
    const sent: string[] = [];
    const run = async (allowed: boolean, source: "org" | "local" = "org") => {
      const mock = makeMockPi();
      (mock.pi as unknown as { sendUserMessage: (m: string) => void }).sendUserMessage = (m) =>
        sent.push(m);
      registerCommands(mock.pi, async () => ({ allowPrivateMode: allowed, source }));
      await mock.commandHandlers.get("toggle-private")!("", {
        ui: { notify: (msg) => mock.notifications.push(msg) },
      });
      return mock.notifications;
    };

    expect(await run(false)).toEqual([PRIVATE_MODE_REFUSAL]);
    expect(await run(false, "local")).toEqual([LOCAL_PRIVATE_MODE_REFUSAL]);
    expect(sent).toEqual([]);
    expect(await run(true)).toEqual([]);
    expect(sent[0]).toContain("[librarian:private=on|off]");
  });
});
