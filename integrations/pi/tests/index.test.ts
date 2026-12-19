import { startLibrarianServer } from "@the-librarian/server-node";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
    const callbacks = new Map<
      string,
      (event: unknown, ctx: unknown) => Promise<{ result: { output: string } }>
    >();
    const pi = {
      registerTool(def: { name: string }) {
        tools.push(def.name);
      },
      registerCommand(name: string) {
        commands.push(name);
      },
      on(
        event: string,
        handler: (event: unknown, ctx: unknown) => Promise<{ result: { output: string } }>,
      ) {
        events.push(event);
        callbacks.set(event, handler);
      },
      sendUserMessage() {},
    } as unknown as ExtensionAPI;

    return { pi, tools, commands, events, callbacks };
  }

  it("runs the user shell toggle without prompting and respects local policy", async ({
    onTestFinished,
  }) => {
    const srv = await startLibrarianServer({
      dataDir: path.join(tmp, "server"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    onTestFinished(() => srv.close());
    for (const allowed of [true, false]) {
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          mcpUrl: srv.url + "/mcp",
          token: srv.configStore.getConfig().adminToken,
          allowPrivateMode: allowed,
        }),
      );
      const mock = makeMockPi();
      librarian(mock.pi);
      const ctx = { cwd: tmp, sessionManager: { getSessionId: () => "pi-test" } };
      const toggle = async () =>
        (await mock.callbacks.get("user_bash")!({ command: "librarian private" }, ctx)).result
          .output;
      const send = async (content: string) =>
        mock.callbacks.get("agent_end")!(
          { messages: [{ role: "user", content, timestamp: Date.now() + 1 }] },
          ctx,
        );
      expect(await toggle()).toContain(allowed ? "now ON" : "disabled on this machine");
      if (!allowed) continue;
      await send("hidden");
      expect(await toggle()).toContain("now OFF");
      await send("visible");
      expect(srv.sqlite.db.exec("SELECT text FROM turns").rows).toEqual([{ text: "visible" }]);
    }
  });
  it("stays dormant when unconfigured", async () => {
    const mock = makeMockPi();
    librarian(mock.pi);
    expect(mock.tools).toEqual([]);
    expect(mock.events).toEqual([]);
    expect(mock.commands).toEqual([]);
  });

  it("wires the 4 read-only tools, primer hook, capture hook, and user shell when configured", () => {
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
    expect(mock.commands).toEqual([]);
    expect(mock.events).toEqual([
      "before_agent_start",
      "session_compact",
      "agent_end",
      "user_bash",
    ]);
  });
});
