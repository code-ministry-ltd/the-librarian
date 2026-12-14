import { describe, expect, it, vi } from "vitest";
import { registerCommands } from "../src/commands.js";
import {
  PRIVATE_OFF_MARKER,
  PRIVATE_ON_MARKER,
  PrivateModeRegistry,
  scanPrivateMarker,
} from "../src/private-mode.js";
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

describe("PrivateModeRegistry and marker scanning", () => {
  it("tracks last marker seen in text (last wins)", () => {
    expect(scanPrivateMarker("ordinary text")).toBeNull();
    expect(scanPrivateMarker(`hello ${PRIVATE_ON_MARKER}`)).toBe("on");
    expect(scanPrivateMarker(`${PRIVATE_ON_MARKER} then ${PRIVATE_OFF_MARKER}`)).toBe("off");
    expect(scanPrivateMarker(`${PRIVATE_OFF_MARKER} then ${PRIVATE_ON_MARKER}`)).toBe("on");
  });

  it("toggles per session independently and cleans up on delete", () => {
    const reg = new PrivateModeRegistry();
    expect(reg.isPrivate("a")).toBe(false);
    expect(reg.toggle("a")).toBe(true);
    expect(reg.isPrivate("a")).toBe(true);
    expect(reg.isPrivate("b")).toBe(false);
    expect(reg.toggle("a")).toBe(false);
    reg.delete("a");
    expect(reg.isPrivate("a")).toBe(false);
  });
});

describe("Cordis v2 slash commands", () => {
  it("registers exactly /continue and /toggle-private (no /handoff or /takeover) and disposes cleanly", () => {
    const { registered, runtime } = makeHarness();
    const dispose = registerCommands(runtime, new PrivateModeRegistry());
    expect([...registered.keys()].sort()).toEqual(["continue", "toggle-private"]);
    dispose();
    expect(registered.size).toBe(0);
  });

  it("/continue queues list_sessions -> read_session(mode=resume) flow via agent.followup", async () => {
    const { runtime, followups, invoke } = makeHarness();
    registerCommands(runtime, new PrivateModeRegistry());
    const result = await invoke("continue", " billing fix");
    expect(result.kind).toBe("success");
    expect(followups).toHaveLength(1);
    const text = followups[0]?.content[0]?.text ?? "";
    expect(text).toContain("list_sessions");
    expect(text).toContain("read_session");
    expect(text).toContain('"mode": "resume"');
    expect(text).toContain("billing fix");
    expect(followups[0]?.role).toBe("user");
    expect(followups[0]?.source.kind).toBe("user");
  });

  it("/toggle-private flips session privacy state and injects the canonical v2 marker", async () => {
    const { runtime, injected, invoke } = makeHarness();
    const priv = new PrivateModeRegistry();
    registerCommands(runtime, priv);

    const onRes = await invoke("toggle-private");
    expect(onRes.kind).toBe("success");
    expect(priv.isPrivate("sess-1")).toBe(true);
    expect(injected[0]?.content[0]?.text).toContain(PRIVATE_ON_MARKER);
    expect(injected[0]?.content[0]?.text).toContain("client-side");

    const offRes = await invoke("toggle-private");
    expect(offRes.kind).toBe("success");
    expect(priv.isPrivate("sess-1")).toBe(false);
    expect(injected[1]?.content[0]?.text).toContain(PRIVATE_OFF_MARKER);
  });

  it("/toggle-private refuses when organization policy disables private mode", async () => {
    const { runtime, injected, invoke } = makeHarness();
    const priv = new PrivateModeRegistry();
    registerCommands(runtime, priv, () => ({ allowPrivateMode: false, source: "org" }));

    const res = await invoke("toggle-private");
    expect(res.kind).toBe("error");
    expect(res.text).toContain("your organisation owner has not allowed private mode");
    expect(priv.isPrivate("sess-1")).toBe(false);
    expect(injected).toHaveLength(0);
  });

  it("/toggle-private names the local override (not the org) when only this machine disables it", async () => {
    const { runtime, invoke } = makeHarness();
    registerCommands(runtime, new PrivateModeRegistry(), () => ({
      allowPrivateMode: false,
      source: "local",
    }));
    const res = await invoke("toggle-private");
    expect(res.kind).toBe("error");
    expect(res.text).toContain("disabled on this machine");
    expect(res.text).not.toContain("organisation");
  });
});
