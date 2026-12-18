import { describe, expect, it, vi } from "vitest";
import { registerCommands } from "../src/commands.js";
import { PrivateModeRegistry } from "../src/private-mode.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CordisAgent,
  CordisCommandDefinition,
  CordisCommandRuntime,
  CordisUserMessage,
} from "../src/types.js";

function makeHarness() {
  const registered = new Map<string, CordisCommandDefinition>();
  const runtime: CordisCommandRuntime = {
    register(def) {
      registered.set(def.name, def);
      return () => {
        registered.delete(def.name);
      };
    },
  };
  const followups: CordisUserMessage[] = [];
  const injected: CordisUserMessage[] = [];
  const agent: CordisAgent = {
    session: { id: "sess-1" },
    followup: vi.fn((msg) => followups.push(msg)),
    inject: vi.fn((msg) => injected.push(msg)),
  };
  const invoke = (name: string, rawInput = "") => {
    const def = registered.get(name);
    if (!def) throw new Error(`command not registered: ${name}`);
    return def.handler({
      commandId: "cmd-1",
      agent,
      rawInput,
      attachments: [],
      signal: new AbortController().signal,
    });
  };
  return { registered, runtime, agent, followups, injected, invoke };
}

describe("Librarian privacy", () => {
  it("waits for a pending policy denial before confirming privacy", async ({ onTestFinished }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const priv = new PrivateModeRegistry("aeven", { XDG_STATE_HOME: dir });
    const { runtime, invoke } = makeHarness();
    let deny!: () => void;
    const gate = new Promise<{ allowPrivateMode: boolean }>((resolve) => {
      deny = () => resolve({ allowPrivateMode: false });
    });
    registerCommands(runtime, priv, () => gate);
    let settled = false;
    const result = Promise.resolve(invoke("librarian-private")).then((value) => {
      settled = true;
      return value;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    deny();
    expect((await result).text).toContain("organisation");
    expect(priv.isPrivate("sess-1")).toBe(false);
  });
  it("toggles only this session across restarts without sending messages", async ({
    onTestFinished,
  }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-"));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const registry = () => new PrivateModeRegistry("aeven", { XDG_STATE_HOME: dir });
    const { runtime, registered, invoke, injected, followups } = makeHarness();
    const dispose = registerCommands(runtime, registry());
    expect([...registered.keys()]).toEqual(["librarian-private"]);
    expect((await invoke("librarian-private")).text).toContain("now ON");
    expect(registry().isPrivate("sess-1")).toBe(true);
    expect(registry().isPrivate("sess-2")).toBe(false);
    expect((await invoke("librarian-private")).text).toContain("now OFF");
    expect([...injected, ...followups]).toEqual([]);
    dispose();
    expect(registered.size).toBe(0);
  });
  it("/librarian-private refuses when organization policy disables private mode", async () => {
    const { runtime, injected, invoke } = makeHarness();
    const priv = new PrivateModeRegistry();
    registerCommands(runtime, priv, () => ({ allowPrivateMode: false, source: "org" }));

    const res = await invoke("librarian-private");
    expect(res.kind).toBe("error");
    expect(res.text).toContain("your organisation owner has not allowed private mode");
    expect(priv.isPrivate("sess-1")).toBe(false);
    expect(injected).toHaveLength(0);
  });

  it("/librarian-private names the local override (not the org) when only this machine disables it", async () => {
    const { runtime, invoke } = makeHarness();
    registerCommands(runtime, new PrivateModeRegistry(), () => ({
      allowPrivateMode: false,
      source: "local",
    }));
    const res = await invoke("librarian-private");
    expect(res.kind).toBe("error");
    expect(res.text).toContain("disabled on this machine");
    expect(res.text).not.toContain("organisation");
  });
});
