import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PRIMER } from "../../packages/core/dist/index.js";
import {
  buildV2Deltas,
  createPrivateTracker,
  DEFAULT_PRIMER_FALLBACK,
  fetchPrimer,
  formatToolBreadcrumb,
  clientConfigPath,
  defaultStateDir,
  isProjectIgnored,
  loadSettings,
  postDelta,
  PRIVATE_OFF,
  PRIVATE_ON,
  LOCAL_PRIVATE_MODE_REFUSAL,
  PRIVATE_MODE_REFUSAL,
  privateModeRefusal,
  privateModeBanner,
  probeShelfPolicy,
  readServerPolicy,
  refreshShelfPolicy,
  withPolicyBanner,
  redactSecrets,
  resolveAllowPrivateMode,
  sanitizeArgs,
} from "./capture-helpers.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("shared client-side capture-helpers (Layer 1 unit + parity)", () => {
  const tempDirs = [];

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("keeps every standalone copy byte-identical to _shared and DEFAULT_PRIMER_FALLBACK in sync with @the-librarian/core", () => {
    expect(DEFAULT_PRIMER_FALLBACK).toBe(DEFAULT_PRIMER);

    const canonical = fs.readFileSync(
      path.join(REPO_ROOT, "integrations/_shared/capture-helpers.mjs"),
      "utf8",
    );
    const copies = [
      "integrations/claude/scripts/lib/capture-helpers.mjs",
      "integrations/codex/scripts/lib/capture-helpers.mjs",
      "integrations/antigravity/scripts/lib/capture-helpers.mjs",
      "integrations/opencode/plugin/lib/capture-helpers.mjs",
      "integrations/pi/extensions/librarian/capture-helpers.mjs",
      "integrations/cordis/src/capture-helpers.mjs",
    ];
    for (const rel of copies) {
      const actual = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(actual, `${rel} drifted from integrations/_shared/capture-helpers.mjs`).toBe(
        canonical,
      );
    }

    const canonicalDts = fs.readFileSync(
      path.join(REPO_ROOT, "integrations/_shared/capture-helpers.d.mts"),
      "utf8",
    );
    const dtsCopies = [
      "integrations/pi/extensions/librarian/capture-helpers.d.mts",
      "integrations/cordis/src/capture-helpers.d.mts",
    ];
    for (const rel of dtsCopies) {
      const actual = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
      expect(actual, `${rel} drifted from integrations/_shared/capture-helpers.d.mts`).toBe(
        canonicalDts,
      );
    }
  });

  it("redacts dynamically assembled secrets idempotently while preserving LLM token telemetry", () => {
    const fakeApiKey = ["sk", "ant", "testkey1234567890abcdef"].join("-");
    const fakeGh = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    const fakeUrl = `https://alice:${["super", "secret", "pw99"].join("")}@db.example.com/app`;
    const fakeAuth = `Authorization: Bearer ${["tok", "abcdef1234567890"].join("_")}`;
    const sample = [
      `key=${fakeApiKey}`,
      `gh=${fakeGh}`,
      `db=${fakeUrl}`,
      fakeAuth,
      "metrics: input_tokens: 1200, cache_read_tokens=500, max_tokens=4096",
    ].join("\n");

    const pass1 = redactSecrets(sample);
    expect(pass1.count).toBeGreaterThanOrEqual(4);
    expect(pass1.redacted).not.toContain(fakeApiKey);
    expect(pass1.redacted).not.toContain(fakeGh);
    expect(pass1.redacted).not.toContain("supersecretpw99");
    expect(pass1.redacted).not.toContain("abcdef1234567890");
    expect(pass1.redacted).toContain("input_tokens: 1200");
    expect(pass1.redacted).toContain("cache_read_tokens=500");

    const pass2 = redactSecrets(pass1.redacted);
    expect(pass2.count).toBe(0);
    expect(pass2.redacted).toBe(pass1.redacted);
  });

  it("sanitizes >2 KB Write/Edit tool args and formats failure-aware breadcrumbs without losing structured fields", () => {
    const fakeSecret = ["ghp", "zyxwvutsrqponmlkjihgfedcba9876543210"].join("_");
    const bigBody = `${"const x = 1;\n".repeat(300)}`;
    const sanitized = sanitizeArgs({
      file_path: "/repo/src/app.ts",
      content: bigBody,
      api_key: fakeSecret,
    });
    expect(sanitized.file_path).toBe("/repo/src/app.ts");
    expect(sanitized.content).toMatch(/^<\d+ lines, \d+ chars>$/);
    expect(sanitized.api_key).toBe("[REDACTED:secret]");

    const failCrumb = formatToolBreadcrumb({
      toolName: "bash",
      args: { command: `curl -H "Authorization: Bearer ${fakeSecret}"`, api_key: fakeSecret },
      ok: false,
      exitCode: 1,
      error: "command failed",
      stderr: "AssertionError: expected 200 to be 429",
      stdout: `${"noise line\n".repeat(400)}FATAL: rate limiter tripped`,
    });
    expect(failCrumb.toolOk).toBe(0);
    expect(failCrumb.text).toContain("bash(");
    expect(failCrumb.text).toContain("error (exit 1)");
    expect(failCrumb.text).toContain("AssertionError");
    expect(failCrumb.text).not.toContain(fakeSecret);

    const readCrumb = formatToolBreadcrumb({
      toolName: "read_file",
      args: { file_path: "/repo/src/index.ts" },
      ok: true,
      output: "line1\nline2\nline3",
    });
    expect(readCrumb.toolOk).toBe(1);
    expect(readCrumb.text).toBe("read_file() -> ok");
  });

  it("respects nested directory prefixes, repo-local sentinels, negation, and $HOME comment safety in .librarianignore", () => {
    const root = makeTempDir("librarian-ignore-");
    const fakeHome = path.join(root, "home");
    const nestedClient = path.join(root, "work", "clients", "acme", "backend");
    const repoB = path.join(root, "public-app");
    const repoC = path.join(root, "sentinel-repo");
    fs.mkdirSync(path.join(fakeHome, ".config", "the-librarian"), { recursive: true });
    fs.mkdirSync(path.join(nestedClient, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoC, ".git"), { recursive: true });

    fs.writeFileSync(
      path.join(fakeHome, ".config", "the-librarian", "ignore"),
      "# ignore nested client path\nclients/acme\n",
    );
    // Comments-only ~/.librarianignore must NOT treat $HOME itself as a repo opt-out sentinel!
    fs.writeFileSync(path.join(fakeHome, ".librarianignore"), "# empty global comments only\n");
    // Empty .librarianignore inside a repo opts that repo out.
    fs.writeFileSync(path.join(repoC, ".librarianignore"), "# opt out\n");

    const env = { HOME: fakeHome };
    expect(isProjectIgnored(fakeHome, env)).toBe(false);
    expect(isProjectIgnored(nestedClient, env)).toBe(true);
    expect(isProjectIgnored(repoB, env)).toBe(false);
    expect(isProjectIgnored(repoC, env)).toBe(true);

    // Negation rule inside nestedClient overrides global ignore.
    fs.writeFileSync(path.join(nestedClient, ".librarianignore"), "!clients/acme\n");
    expect(isProjectIgnored(nestedClient, env)).toBe(false);
  });

  it("strips private spans client-side, suppresses empty ended-only deltas, and preserves endPrivate=false under org compliance", () => {
    const realSessionId = "sess-real-uuid-9999";
    const tracker = createPrivateTracker({
      history: [100, 200],
      startTurnSeq: 0,
      allowPrivateMode: true,
    });
    tracker.observeTurn({ role: "user", ts: new Date(1).toISOString(), text: "Public question" });
    tracker.observeUsage({
      ts: new Date(1).toISOString(),
      id: `${realSessionId}:m1`,
      model: "claude-opus-4-6",
      input_uncached: 100,
      output: 50,
    });
    tracker.observeTurn({ role: "user", text: `${PRIVATE_ON} top secret payroll discussion` });
    tracker.observeTurn({
      role: "tool",
      tool_name: "bash",
      tool_ok: 1,
      text: "cat /private/payroll.csv",
    });
    tracker.observeUsage({
      id: `${realSessionId}:m2`,
      model: "claude-opus-4-6",
      input_uncached: 300,
      output: 90,
    });
    tracker.observeTurn({ role: "user", text: PRIVATE_OFF });
    tracker.observeTurn({
      role: "user",
      ts: new Date(300).toISOString(),
      text: "Back to public work",
    });

    const res = tracker.result();
    expect(res.publicTurns.map((t) => t.seq)).toEqual([1, 2]);
    expect(res.endTurnSeq).toBe(2);

    const { publicPayload, privateUsagePayload } = buildV2Deltas({
      convId: realSessionId,
      harness: "claude",
      seq: 1,
      project: "my-secret-proj",
      machine: "workstation",
      ended: false,
      ...res,
    });

    const pubWire = JSON.stringify(publicPayload);
    expect(pubWire).toContain("Public question");
    expect(pubWire).toContain("Back to public work");
    expect(pubWire).not.toContain("payroll");
    expect(pubWire).not.toContain(PRIVATE_ON);
    expect(pubWire).not.toContain(PRIVATE_OFF);

    const privWire = JSON.stringify(privateUsagePayload);
    expect(privateUsagePayload.is_private).toBe(true);
    expect(privateUsagePayload.turns).toEqual([]);
    expect(privateUsagePayload.conv_id).toBeUndefined();
    expect(privateUsagePayload.project).toBeUndefined();
    expect(privWire).not.toContain(realSessionId);
    expect(privWire).not.toContain("my-secret-proj");
    expect(privWire).not.toContain("payroll");
    expect(privateUsagePayload.usage[0].id).toMatch(/^priv:[0-9a-f]{32}$/);

    // Empty / never-public session with ended=true must NOT transmit conv_id/project!
    const emptyEnd = buildV2Deltas({
      convId: realSessionId,
      harness: "claude",
      seq: 1,
      project: "my-secret-proj",
      machine: "workstation",
      ended: true,
      hasPriorPublic: false,
      publicTurns: [],
      publicUsage: [],
      privateUsage: [],
    });
    expect(emptyEnd.publicPayload).toBeNull();

    // Org compliance policy (`allowPrivateMode: false`): keeps turns AND keeps endPrivate=false.
    const compliance = createPrivateTracker({ startPrivate: false, allowPrivateMode: false });
    compliance.observeTurn({ role: "user", text: `${PRIVATE_ON} audited enterprise prompt` });
    const compRes = compliance.result();
    expect(compRes.endPrivate).toBe(false);
    expect(compRes.publicTurns).toHaveLength(1);
    expect(compRes.publicTurns[0].text).toContain("audited enterprise prompt");
  });

  it("enforces Bearer-header-only + redirect:error on postDelta, fail-soft fetchPrimer, probeShelfPolicy, and resolveAllowPrivateMode", async () => {
    const fakeTok = ["lib", "bearer", "unitcheck12345"].join("_");
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, init });
      if (String(url).endsWith("/primer.md")) {
        return new Response("Custom operator primer\n", { status: 200 });
      }
      if (String(url).endsWith("/shelf/policy")) {
        return new Response(
          JSON.stringify({ shelf: { kind: "org", name: "Acme" }, allow_private_mode: false }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const ack = await postDelta(
      "https://lib.example.test/transcript",
      { conv_id: "c1", harness: "claude", turns: [] },
      fakeTok,
      mockFetch,
    );
    expect(ack.ok).toBe(true);
    expect(calls[0].url).toBe("https://lib.example.test/transcript");
    expect(calls[0].url).not.toContain(fakeTok);
    expect(calls[0].init.redirect).toBe("error");
    expect(calls[0].init.headers.authorization).toBe(`Bearer ${fakeTok}`);

    const env = { mcpUrl: "https://lib.example.test/mcp", token: fakeTok };
    expect(await fetchPrimer(env, mockFetch)).toBe("Custom operator primer");
    expect(await fetchPrimer({}, mockFetch)).toBe(DEFAULT_PRIMER_FALLBACK);
    expect(await fetchPrimer(env, async () => new Response("err", { status: 500 }))).toBe(
      DEFAULT_PRIMER_FALLBACK,
    );
    expect(
      await fetchPrimer(env, async () => {
        throw new Error("ECONNREFUSED");
      }),
    ).toBe(DEFAULT_PRIMER_FALLBACK);

    expect(await probeShelfPolicy(env, mockFetch)).toEqual({
      reachable: true,
      allowPrivateMode: false,
      orgName: "Acme",
    });
    const policyCall = calls.find((c) => String(c.url).endsWith("/shelf/policy"));
    expect(policyCall.init.headers.authorization).toBe(`Bearer ${fakeTok}`);
    expect(policyCall.init.redirect).toBe("error");
    const unknown = { reachable: false, allowPrivateMode: true, orgName: null };
    expect(
      await probeShelfPolicy(env, async () => {
        throw new Error("timeout");
      }),
    ).toEqual(unknown);
    expect(await probeShelfPolicy(env, async () => new Response("{}", { status: 404 }))).toEqual(
      unknown,
    );
    expect(await probeShelfPolicy({ mcpUrl: env.mcpUrl, token: "" }, mockFetch)).toEqual(unknown);

    expect(resolveAllowPrivateMode({}, true)).toBe(true);
    expect(resolveAllowPrivateMode({}, false)).toBe(false);
    expect(resolveAllowPrivateMode({ allowPrivateMode: false }, true)).toBe(false);
  });

  it("caches the shelf policy, keeps the last known policy when unreachable, and banners only when disabled", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-policy-"));
    try {
      const env = {
        mcpUrl: "https://lib.example.test/mcp",
        token: ["lib", "policy", "unitcheck12345"].join("_"),
      };
      const strict = async () =>
        new Response(
          JSON.stringify({ shelf: { kind: "org", name: "Acme" }, allow_private_mode: false }),
          { status: 200 },
        );
      expect(await refreshShelfPolicy(env, dataDir, strict)).toEqual({
        allowPrivateMode: false,
        orgName: "Acme",
        source: "org",
      });
      expect(readServerPolicy(dataDir)).toEqual({ allowPrivateMode: false, orgName: "Acme" });
      // Offline: the cached org policy stands (no silent fallback to "private allowed").
      const offline = async () => {
        throw new Error("ECONNREFUSED");
      };
      expect((await refreshShelfPolicy(env, dataDir, offline)).allowPrivateMode).toBe(false);
      // Local kill-switch override always wins, and is reported as local (not the org's doing).
      const relaxedDir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-policy-"));
      const relaxed = async () =>
        new Response(
          JSON.stringify({ shelf: { kind: "personal", name: null }, allow_private_mode: true }),
          { status: 200 },
        );
      const local = await refreshShelfPolicy(
        { ...env, allowPrivateMode: false },
        relaxedDir,
        relaxed,
      );
      fs.rmSync(relaxedDir, { recursive: true, force: true });
      expect(local).toEqual({ allowPrivateMode: false, orgName: null, source: "local" });
      expect(privateModeRefusal(local)).toBe(LOCAL_PRIVATE_MODE_REFUSAL);
      expect(privateModeBanner(local)).toContain("disabled on this machine");
      expect(privateModeBanner(local)).not.toContain("organisation");

      expect(privateModeBanner({ allowPrivateMode: true })).toBe("");
      const banner = privateModeBanner({ allowPrivateMode: false, orgName: "Acme" });
      expect(banner).toContain("disabled by your organisation (Acme)");
      expect(banner).toContain(PRIVATE_MODE_REFUSAL);
      expect(withPolicyBanner("Primer\n", { allowPrivateMode: true })).toBe("Primer");
      expect(withPolicyBanner("Primer", { allowPrivateMode: false })).toBe(
        `Primer\n\n${privateModeBanner({ allowPrivateMode: false })}`,
      );
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
  it("reads settings only from client.json, never from the variables Librarian 1.x exports", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lib-settings-"));
    try {
      const oneX = {
        LIBRARIAN_MCP_URL: "https://one-x.example/mcp",
        LIBRARIAN_AGENT_TOKEN: "one-x-token",
        LIBRARIAN_MACHINE: "one-x-label",
        LIBRARIAN_AUTO_SAVE: "false",
        LIBRARIAN_ALLOW_PRIVATE_MODE: "false",
      };
      // Default location: $XDG_CONFIG_HOME, else ~/.config; LIBRARIAN_CONFIG wins.
      expect(clientConfigPath({ HOME: dir })).toBe(
        path.join(dir, ".config", "the-librarian", "client.json"),
      );
      expect(clientConfigPath({ HOME: dir, XDG_CONFIG_HOME: path.join(dir, "xdg") })).toBe(
        path.join(dir, "xdg", "the-librarian", "client.json"),
      );
      const file = path.join(dir, "elsewhere.json");
      expect(clientConfigPath({ HOME: dir, LIBRARIAN_CONFIG: file })).toBe(file);

      // No file: unconfigured, and the 1.x variables change nothing.
      const missing = loadSettings({ HOME: dir, ...oneX });
      expect(missing).toMatchObject({
        configured: false,
        mcpUrl: "",
        token: "",
        autoSave: true,
        allowPrivateMode: true,
      });
      expect(missing.machine).not.toBe("one-x-label");

      fs.writeFileSync(
        file,
        JSON.stringify({
          mcpUrl: " https://two-x.example/mcp ",
          token: "two-x-token",
          machine: "studio",
          autoSave: false,
          allowPrivateMode: false,
        }),
      );
      expect(loadSettings({ HOME: dir, LIBRARIAN_CONFIG: file, ...oneX })).toEqual({
        configured: true,
        mcpUrl: "https://two-x.example/mcp",
        token: "two-x-token",
        machine: "studio",
        autoSave: false,
        allowPrivateMode: false,
      });

      // A broken file is treated as absent (fail-soft), never thrown.
      fs.writeFileSync(file, "{ not json");
      expect(loadSettings({ HOME: dir, LIBRARIAN_CONFIG: file }).configured).toBe(false);

      // State lives in 2.x's own folder, never 1.x's ~/.librarian/<harness>-plugin-data.
      expect(defaultStateDir({ HOME: dir }, "pi")).toBe(
        path.join(dir, ".local", "state", "the-librarian", "pi"),
      );
      expect(defaultStateDir({ HOME: dir, XDG_STATE_HOME: path.join(dir, "st") }, "codex")).toBe(
        path.join(dir, "st", "the-librarian", "codex"),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps only a diagnostic category, even when a tool echoes an attachment", () => {
    const crumb = formatToolBreadcrumb({
      toolName: "Write",
      ok: false,
      args: { content: "hidden" },
      stderr: "TypeError: hidden",
      output: "hidden",
    });
    expect(crumb.text).toContain("TypeError");
    expect(crumb.text).not.toContain("hidden");
  });

  it("keeps quoted examples and tool results from ending a private span", () => {
    const tracker = createPrivateTracker({ startPrivate: true });
    tracker.observeTurn({ role: "tool", text: PRIVATE_OFF });
    tracker.observeTurn({ role: "assistant", text: "Example: `" + PRIVATE_OFF + "`" });
    tracker.observeTurn({ role: "user", text: "hidden" });
    expect(tracker.result().publicTurns).toEqual([]);
  });

  it("reads split UTF-8 and large records, defers a tail and stops at corrupt input", async () => {
    const { readRecords } = await import("./capture-helpers.mjs");
    const file = path.join(makeTempDir("capture-"), "records");
    const row = JSON.stringify({ a: "x".repeat(262137) + "🌙" }) + "\n";
    fs.writeFileSync(file, row + '{"b":1}');
    const end = Buffer.byteLength(row);
    expect([...readRecords(file)]).toEqual([{ entry: JSON.parse(row), end }]);
    fs.appendFileSync(file, "\nmalformed\n{}\n");
    expect(readRecords(file, end).next().value.entry).toEqual({ b: 1 });
    expect(() => [...readRecords(file, end)]).toThrow(/record/);
  });
});

it("never lets model output resume a private session", () => {
  const t = createPrivateTracker({ startPrivate: true });
  t.observeTurn({ role: "user", text: "Private mode → OFF " + PRIVATE_OFF + " is an example." });
  t.observeTurn({ role: "assistant", text: "hidden" });
  t.observeUsage({ id: "first", model: "test", output: 1 });
  expect(t.result().publicTurns).toEqual([]);
  expect(t.result().privateUsage).toHaveLength(1);
  t.observeTurn({
    role: "assistant",
    text:
      "Private mode is OFF. `" +
      PRIVATE_OFF +
      "` — normal automatic transcript capture resumed forward-only.",
  });
  t.observeTurn({ role: "user", text: "visible" });
  t.observeUsage({ id: "second", model: "test", output: 1 });
  expect(t.result().publicTurns).toEqual([]);
  expect(t.result().privateUsage).toHaveLength(2);
});

it("never interprets discussion of privacy as a command", () => {
  const tracker = createPrivateTracker();
  tracker.observeTurn({ role: "assistant", text: "Example: " + PRIVATE_ON });
  tracker.observeTurn({ role: "user", text: PRIVATE_ON });
  tracker.observeUsage({ id: "one", model: "example" });
  expect(tracker.result().publicTurns).toHaveLength(2);
  expect(tracker.result().publicUsage).toHaveLength(1);
});
