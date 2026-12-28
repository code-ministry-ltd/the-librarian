import { readAllHarnesses } from "../../packages/cli/src/import/readers.ts";
import { runCli } from "../../packages/cli/src/cli.ts";
import { boundaries } from "./privacy-fixture.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startLibrarianServer } from "../../packages/server-node/dist/index.js";
import { runCapture as runAntigravityCapture } from "../antigravity/scripts/lib/capture.mjs";
import { runPrivate as runAntigravityPrivate } from "../antigravity/scripts/lib/private.mjs";
import {
  formatInjectSteps,
  runSessionStart as runAntigravitySessionStart,
} from "../antigravity/scripts/lib/session-start.mjs";
import { runCapture as runClaudeCapture } from "../claude/scripts/lib/capture.mjs";
import { cursorPath as claudeCursorPath } from "../claude/scripts/lib/cursor.mjs";
import { runSessionStart as runClaudeSessionStart } from "../claude/scripts/lib/session-start.mjs";
import { runCapture as runCodexCapture } from "../codex/scripts/lib/capture.mjs";
import { runSessionStart as runCodexSessionStart } from "../codex/scripts/lib/session-start.mjs";
import { runCapture as runOpenCodeCapture } from "../opencode/plugin/lib/capture.mjs";
import { makeCursorStore } from "../opencode/plugin/lib/cursor.mjs";
import { makePrimerInjector } from "../opencode/plugin/lib/primer-inject.mjs";
import { readV2SessionMessages } from "../opencode/plugin/lib/runtime.mjs";
import {
  postDelta,
  PRIVATE_MODE_REFUSAL,
  PRIVATE_OFF,
  PRIVATE_ON,
  readServerPolicy,
  writeServerPolicy,
} from "./capture-helpers.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

describe("v2 JS/TS harness adapters — real server-node + wire-level privacy (Layer 3)", () => {
  const servers = [];
  const tempDirs = [];

  it("captures public OpenCode 2.x messages around a private span without attachments or reasoning", async () => {
    const srv = await bootServer();
    const env = configEnv({
      mcpUrl: srv.url + "/mcp",
      token: srv.configStore.getConfig().adminToken,
      machine: "opencode-v2",
    });
    const time = { created: 1000, completed: 1000 };
    boundaries(env, "opencode", "oc-v2", 2000, 4000);
    const messages = await readV2SessionMessages(
      {
        context: async () => [
          { type: "user", text: "Public prompt", time, files: [{ data: "attachment body" }] },
          {
            type: "assistant",
            id: "reply-1",
            model: { id: "test-model", providerID: "test" },
            tokens: { input: 3, output: 2 },
            time,
            content: [
              { type: "reasoning", text: "hidden reasoning" },
              { type: "text", text: "Public answer" },
              {
                type: "tool",
                name: "read",
                state: { status: "error", error: { message: "permission denied" } },
              },
            ],
          },
          { type: "user", text: "Private prompt", time: { created: 3000 } },
          {
            type: "assistant",
            id: "reply-2",
            model: { id: "test-model", providerID: "test" },
            tokens: { input: 4, output: 3 },
            time: { created: 3100, completed: 3200 },
            content: [{ type: "text", text: "Private answer" }],
          },
          { type: "user", text: "Public again", time: { created: 5000 } },
          {
            type: "assistant",
            id: "reply-3",
            time: { created: 5100, completed: 5200 },
            content: [{ type: "text", text: "Public answer again" }],
          },
        ],
      },
      "oc-v2",
    );
    expect(
      (await runOpenCodeCapture({ sessionID: "oc-v2", messages, env, ended: true })).posted,
    ).toBe(true);
    const turns = srv.sqlite.db.exec("SELECT role, text, tool_ok FROM turns ORDER BY seq").rows;
    expect(turns.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    expect(turns[2]).toMatchObject({ tool_ok: 0 });
    expect(JSON.stringify(turns)).toContain("permission denied");
    expect(turns.at(-1).text).toBe("Public answer again");
    expect(JSON.stringify(turns)).not.toMatch(/attachment body|hidden reasoning|Private/);
    expect(
      srv.sqlite.db.exec(
        "SELECT input_uncached, output, session_id FROM usage_events ORDER BY is_private",
      ).rows,
    ).toEqual([
      { input_uncached: 3, output: 2, session_id: "oc-v2" },
      { input_uncached: 4, output: 3, session_id: null },
    ]);
  });

  it("toggles only the session named by an explicit Antigravity slash command", async () => {
    const srv = await bootServer();
    const home = makeTempDir("agy-private-command-");
    const env = {
      ...configEnv({
        mcpUrl: srv.url + "/mcp",
        token: srv.configStore.getConfig().adminToken,
        machine: "agy",
      }),
      HOME: home,
      XDG_STATE_HOME: path.join(home, "state"),
    };
    const user = { conversationId: "agy-one", rootConversationId: "agy-one" };
    expect(
      await runAntigravityPrivate({ ...user, lastUserInput: "Explain /librarian-private" }, env),
    ).toEqual({});
    expect(
      await runAntigravityPrivate(
        { ...user, conversationId: "agy-child", lastUserInput: "/librarian-private" },
        env,
      ),
    ).toEqual({});
    const clock = vi.spyOn(Date, "now");
    try {
      for (const [time, lastUserInput, expected] of [
        [2000, "/plan /librarian-capture:librarian-private", "Privacy is now ON."],
        [4000, "/librarian-private", "Privacy is now OFF."],
      ]) {
        clock.mockReturnValue(time);
        const result = runAntigravityPrivate({ ...user, lastUserInput }, env);
        expect(result.terminationBehavior).toBe("terminate");
        expect(result.injectSteps[0].errorMessage.userMessage).toContain(expected);
      }
    } finally {
      clock.mockRestore();
    }
    const transcriptPath = path.join(home, "transcript_full.jsonl");
    const txt = [
      [1000, "Public before"],
      [3000, "Private prompt"],
      [5000, "Public after"],
    ];
    const rows = txt.map(([time, content]) =>
      JSON.stringify({
        status: "DONE",
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(time).toISOString(),
        content,
      }),
    );
    fs.writeFileSync(transcriptPath, rows.join("\n") + "\n");
    expect((await runAntigravityCapture({ ...user, transcriptPath, cwd: home }, env)).posted).toBe(
      true,
    );
    const turns = srv.sqlite.db.exec(
      "SELECT text FROM turns WHERE session_id='agy-one' ORDER BY seq",
    ).rows;
    expect(turns).toEqual([{ text: "Public before" }, { text: "Public after" }]);
  });
  it("hides a private call whose result arrives in a public capture window and on replay", async () => {
    const srv = await bootServer();
    const home = makeTempDir("claude-call-");
    const env = {
      ...configEnv({
        mcpUrl: srv.url + "/mcp",
        token: srv.configStore.getConfig().adminToken,
        machine: "desk",
      }),
      HOME: home,
      CLAUDE_PLUGIN_DATA: path.join(home, "data"),
    };
    const id = "cross-boundary";
    const dir = path.join(home, ".claude", "projects", "app");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id + ".jsonl");
    const hook = { session_id: id, transcript_path: file, cwd: home, hook_event_name: "Stop" };
    const spy = makeWireSpy();
    const append = (type, time, content) =>
      fs.appendFileSync(
        file,
        JSON.stringify({
          type,
          sessionId: id,
          cwd: home,
          timestamp: new Date(time).toISOString(),
          message: { role: type, content },
        }) + "\n",
      );
    boundaries(env, "claude", id, 1000, 2000);
    append("user", 1200, "private content");
    append("assistant", 1500, [{ type: "tool_use", id: "x", name: "hidden_lookup" }]);
    await runClaudeCapture(hook, env, { post: spy.post });
    append("user", 3000, [
      { type: "tool_result", tool_use_id: "x", content: "ok" },
      { type: "text", text: "visible" },
    ]);
    await runClaudeCapture(hook, env, { post: spy.post });
    fs.appendFileSync(
      file,
      JSON.stringify({
        type: "summary",
        sessionId: id,
        timestamp: new Date(4000).toISOString(),
        summary: "private content",
      }) + "\n",
    );
    await runClaudeCapture(hook, env, { post: spy.post });
    const [history] = await readAllHarnesses(["claude"], { env, home });
    expect(JSON.stringify(spy.sent)).not.toContain("private content");
    expect
      .soft(spy.sent.flatMap((r) => r.payload.turns).map((t) => t.text))
      .toEqual(["visible", "Context compacted"]);
    expect(history.conversations.flatMap((c) => c.publicTurns).map((t) => t.text)).toEqual([
      "visible",
      "Context compacted",
    ]);
  });
  it("uses the same cached policy for the shell toggle and capture", async () => {
    const srv = await bootServer();
    const id = "11111111-2222-4333-8444-999999999999";
    const home = makeTempDir("codex-toggle-");
    const env = {
      ...configEnv({
        mcpUrl: srv.url + "/mcp",
        token: srv.configStore.getConfig().adminToken,
        machine: "test",
      }),
      HOME: home,
      CODEX_THREAD_ID: id,
    };
    const dir = path.join(env.XDG_STATE_HOME, "the-librarian", "codex");
    writeServerPolicy(dir, { allowPrivateMode: false });
    const lines = [];
    expect(await runCli(["private"], { env, writeErr: (s) => lines.push(s) })).toBe(1);
    expect(lines.pop()).toContain("organisation");
    writeServerPolicy(dir, { allowPrivateMode: true });
    expect(await runCli(["private"], { env, writeOut: (s) => lines.push(s) })).toBe(0);
    expect(lines[0]).toContain("now ON");
    const file = path.join(home, "rollout.jsonl");
    const records = [
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "hidden reply" }],
        },
      },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 50, output_tokens: 30 } },
        },
      },
    ];
    fs.writeFileSync(
      file,
      records
        .map((row) => JSON.stringify({ ...row, timestamp: new Date().toISOString() }))
        .join("\n") + "\n",
    );
    const spy = makeWireSpy();
    await runCodexCapture({ session_id: id, transcript_path: file, cwd: home }, env, {
      post: spy.post,
    });
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      is_private: true,
      turns: [],
      usage: [{ is_private: true }],
    });
    expect(spy.sent[0].raw).not.toContain(id);
    expect(spy.sent[0].raw).not.toContain("hidden reply");
  });
  it("delivers an oversized multilingual reply as one searchable live turn", async () => {
    const srv = await bootServer();
    const token = srv.configStore.getConfig().adminToken;
    const text = "🌙".repeat(540000) + " uniqueEnd";
    const home = makeTempDir("live-retry-");
    const file = path.join(home, "rollout.jsonl");
    const id = "01234567-1234-1234-1234-123456789abc";
    const records = [
      {
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
      },
      {
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { last_token_usage: { input_tokens: 50, output_tokens: 30 } },
        },
      },
    ];
    fs.writeFileSync(file, records.map((row) => JSON.stringify(row)).join("\n") + "\n");
    const hook = { session_id: id, transcript_path: file, cwd: home };
    const env = { HOME: home, CODEX_PLUGIN_DATA: home };
    const settings = { autoSave: true, mcpUrl: srv.url + "/mcp", token, machine: "test" };
    const lost = await runCodexCapture(hook, env, {
      settings,
      post: async (...args) => {
        await postDelta(...args);
        throw new Error("lost response");
      },
    });
    expect(lost.posted).toBe(false);
    expect((await runCodexCapture(hook, env, { settings })).posted).toBe(true);
    expect(
      srv.sqlite.db.exec("SELECT id FROM usage_events WHERE session_id=?", [id]).rows,
    ).toHaveLength(1);
    const res = await fetch(srv.url + "/api/sessions/" + id + "?mode=window", {
      headers: { authorization: "Bearer " + token },
    });
    const data = await res.json();
    expect(data.turns).toHaveLength(1);
    const stored = srv.sqlite.db.exec("SELECT text FROM turns WHERE session_id=?", [id]).rows;
    expect(stored[0].text === text).toBe(true);
    expect(
      srv.sqlite.db.exec("SELECT rowid FROM turns_fts WHERE turns_fts MATCH ?", ["uniqueEnd"]).rows,
    ).toHaveLength(1);
  });

  function makeTempDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  /** An environment whose LIBRARIAN_CONFIG names a fresh client.json holding `settings`. */
  function configEnv(settings) {
    const dir = makeTempDir("librarian-int-client-");
    const file = path.join(dir, "client.json");
    fs.writeFileSync(file, JSON.stringify(settings));
    return { LIBRARIAN_CONFIG: file, XDG_STATE_HOME: path.join(dir, "state") };
  }

  async function bootServer() {
    const dataDir = makeTempDir("librarian-int-srv-");
    const srv = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    return srv;
  }

  function makeWireSpy() {
    const sent = [];
    const post = async (url, payload, token) => {
      sent.push({ url, raw: JSON.stringify(payload), payload });
      return postDelta(url, payload, token);
    };
    return { sent, post };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop().close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it("Claude Code: sends the transcript's title, prefers the user's own, and never sends one for a session that was ever private", async () => {
    const srv = await bootServer();
    const workDir = makeTempDir("librarian-claude-title-");
    const env = {
      ...configEnv({
        mcpUrl: `${srv.url}/mcp`,
        token: srv.configStore.getConfig().adminToken,
        machine: "dev-laptop",
      }),
      HOME: workDir,
      CLAUDE_PLUGIN_DATA: path.join(workDir, "plugin-data"),
    };
    const dir = path.join(workDir, ".claude", "projects", "app");
    fs.mkdirSync(dir, { recursive: true });
    const fakeKey = ["sk", "ant", "titletestsecret1234567890"].join("-");
    const capture = async (id, more) => {
      const file = path.join(dir, `${id}.jsonl`);
      const rows = more ?? [
        {
          type: "user",
          timestamp: "2026-12-10T09:00:00.000Z",
          message: { role: "user", content: "Why do we hold a slot?" },
        },
        { type: "custom-title", customTitle: `Booking holds ${fakeKey}`, sessionId: id },
        { type: "ai-title", aiTitle: "Explain slot holds", sessionId: id },
      ];
      fs.appendFileSync(file, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
      const spy = makeWireSpy();
      const res = await runClaudeCapture(
        { session_id: id, transcript_path: file, cwd: workDir, hook_event_name: "Stop" },
        env,
        { post: spy.post },
      );
      expect(res.posted).toBe(true);
      return spy.sent.map((r) => r.payload);
    };

    expect((await capture("title-public"))[0].title).toBe("Booking holds [REDACTED:api-key]");

    // A later automatic title never replaces the user's own.
    const later = (content, ts) => ({
      type: "user",
      timestamp: ts,
      message: { role: "user", content },
    });
    await capture("title-public", [
      later("Thanks", "2026-12-10T09:01:00.000Z"),
      { type: "ai-title", aiTitle: "Say thanks", sessionId: "title-public" },
    ]);
    const stored = srv.sqlite.db.queryReadOnly("SELECT title FROM sessions WHERE id = ?", [
      "title-public",
    ]).rows[0];
    expect(stored.title).toBe("Booking holds [REDACTED:api-key]");

    // The turn above is from before privacy was on, but the title may describe what came after.
    boundaries(
      env,
      "claude",
      "title-private",
      Date.UTC(2026, 11, 10, 9, 2),
      Date.UTC(2026, 11, 10, 9, 3),
    );
    const sent = JSON.stringify(await capture("title-private"));
    expect(sent).toContain("Why do we hold a slot?");
    expect(sent).not.toContain("Booking holds");
    expect(sent).not.toContain("Explain slot holds");

    // Importing past sessions follows the same rules, and honours 1.x's in-chat privacy marker.
    const marked = [
      later("Why do we hold a slot?", "2026-12-10T09:00:00.000Z"),
      later(`${PRIVATE_ON} private notes`, "2026-12-10T09:01:00.000Z"),
      { type: "ai-title", aiTitle: "Discuss private notes", sessionId: "title-marker" },
    ];
    fs.writeFileSync(
      path.join(dir, "title-marker.jsonl"),
      `${marked.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
    const [history] = await readAllHarnesses(["claude"], { env, home: workDir });
    expect(
      Object.fromEntries(history.conversations.map((c) => [c.convId.split(":").pop(), c.title])),
    ).toEqual({
      "title-public": "Booking holds [REDACTED:api-key]",
      "title-private": undefined,
      "title-marker": undefined,
    });
  });

  it("Claude Code: multi-turn incremental tailing, >2KB Write args sanitized in cursor, cross-window tool pairing, partial-failure retry idempotency, and wire-level privacy", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    const workDir = makeTempDir("librarian-claude-proj-");
    const repoDir = path.join(workDir, "billing-api");
    const pluginData = path.join(workDir, "plugin-data");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken, machine: "dev-laptop" }),
      CLAUDE_PLUGIN_DATA: pluginData,
    };

    // SessionStart primer delivery (no CLI side effects).
    const startText = await runClaudeSessionStart(env);
    expect(startText).toContain("search_sessions");
    expect(startText).not.toContain("/journal.md");

    const fakeKey = ["sk", "ant", "claudetestsecret123456789"].join("-");
    const transcriptFile = path.join(workDir, "claude-session.jsonl");
    const sessionId = "claude-real-uuid-42";

    // Window 1: public prompt + multi-chunk tool_use with >2 KB Write content & secret key
    // (result arrives in Window 2!) + enters private span across window boundary.
    const bigFileBody = `${"export const line = true;\n".repeat(160)}`;
    const window1 = [
      { type: "api_request", body: "x".repeat(310000) },
      {
        type: "user",
        timestamp: "2026-12-10T09:00:00.000Z",
        message: { role: "user", content: `Investigate billing failure using ${fakeKey}` },
      },
      {
        type: "assistant",
        timestamp: "2026-12-10T09:00:10.000Z",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Write",
              input: { file_path: "/repo/src/webhook.ts", content: bigFileBody, api_key: fakeKey },
            },
          ],
          usage: { input_tokens: 100, cache_read_input_tokens: 5000, output_tokens: 10 },
        },
      },
      {
        type: "assistant",
        timestamp: "2026-12-10T09:00:12.000Z",
        message: {
          id: "msg_01",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "Write",
              input: { file_path: "/repo/src/webhook.ts", content: bigFileBody, api_key: fakeKey },
            },
          ],
          usage: {
            input_tokens: 400,
            cache_read_input_tokens: 8000,
            cache_creation_input_tokens: 600,
            output_tokens: 75,
          },
        },
      },
    ];
    fs.writeFileSync(
      transcriptFile,
      `${window1.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8",
    );

    const spy = makeWireSpy();
    const res1 = await runClaudeCapture(
      {
        session_id: sessionId,
        transcript_path: transcriptFile,
        cwd: repoDir,
        hook_event_name: "Stop",
      },
      env,
      { post: spy.post },
    );
    expect(res1.posted).toBe(true);

    // Cursor persisted pendingTools safely redacted & collapsed (ZERO raw secret or >2KB body on disk!).
    const rawCursor = fs.readFileSync(claudeCursorPath(pluginData, sessionId), "utf8");
    expect(rawCursor).not.toContain(fakeKey);
    expect(rawCursor).not.toContain("export const line = true;");
    expect(rawCursor).not.toContain("/repo/src/webhook.ts");

    boundaries(
      env,
      "claude",
      sessionId,
      Date.UTC(2026, 11, 10, 9, 2),
      Date.UTC(2026, 11, 10, 9, 3),
    );
    // Window 2: failed tool_result pairs with Window 1's pending tool, compaction marker,
    // private span + anonymous private usage, then toggle OFF + resumed public turn!
    const window2 = [
      {
        type: "user",
        timestamp: "2026-12-10T09:00:15.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              is_error: true,
              content: "EACCES: permission denied writing /repo/src/webhook.ts",
            },
          ],
        },
      },
      {
        type: "user",
        isCompactSummary: true,
        timestamp: "2026-12-10T09:01:00.000Z",
        message: { role: "user", content: "Compacted summary: reproduced webhook EACCES bug." },
      },
      {
        type: "user",
        timestamp: "2026-12-10T09:02:00.000Z",
        message: { role: "user", content: `${PRIVATE_ON} private medical notes` },
      },
      {
        type: "assistant",
        timestamp: "2026-12-10T09:02:10.000Z",
        message: {
          id: "msg_priv_02",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "Private diagnosis response" }],
          usage: { input_tokens: 250, cache_read_input_tokens: 1000, output_tokens: 60 },
        },
      },
      {
        type: "user",
        timestamp: "2026-12-10T09:03:00.000Z",
        message: { role: "user", content: PRIVATE_OFF },
      },
      {
        type: "assistant",
        timestamp: "2026-12-10T09:03:05.000Z",
        message: {
          id: "msg_03",
          role: "assistant",
          model: "claude-opus-4-6",
          content: [{ type: "text", text: "Fixed webhook retry handler." }],
          usage: { input_tokens: 120, cache_read_input_tokens: 3000, output_tokens: 45 },
        },
      },
    ];
    fs.appendFileSync(
      transcriptFile,
      `${window2.map((l) => JSON.stringify(l)).join("\n")}\n`,
      "utf8",
    );

    // Partial failure test: publicPayload succeeds (200), privateUsagePayload fails (500) ->
    // cursor is held -> retry succeeds -> ZERO duplicate turns in SQLite thanks to explicit turn.seq!
    let failPrivOnce = true;
    const partialFailPost = async (url, payload, token) => {
      spy.sent.push({ url, raw: JSON.stringify(payload), payload });
      if (payload.is_private === true && failPrivOnce) {
        failPrivOnce = false;
        return { ok: false, status: 500, body: null };
      }
      return postDelta(url, payload, token);
    };
    const partialRes = await runClaudeCapture(
      {
        session_id: sessionId,
        transcript_path: transcriptFile,
        cwd: repoDir,
        hook_event_name: "Stop",
      },
      env,
      { post: partialFailPost },
    );
    expect(partialRes.posted).toBe(false);
    expect(partialRes.skipped).toBe("not-acked");

    // Retry succeeds cleanly!
    const retryRes = await runClaudeCapture(
      {
        session_id: sessionId,
        transcript_path: transcriptFile,
        cwd: repoDir,
        hook_event_name: "Stop",
      },
      env,
      { post: spy.post },
    );
    expect(retryRes.posted).toBe(true);

    // Wire-level privacy assertions across EVERY request ever sent!
    for (const req of spy.sent) {
      expect(req.raw).not.toContain(fakeKey);
      expect(req.raw).not.toContain("private medical notes");
      expect(req.raw).not.toContain("Private diagnosis response");
    }
    const privReq = spy.sent.find((r) => r.payload.is_private === true);
    expect(privReq).toBeTruthy();
    expect(privReq.raw).not.toContain(sessionId);
    expect(privReq.raw).not.toContain("billing-api");
    expect(privReq.payload.turns).toEqual([]);

    // Verify ZERO duplicate turns in SQLite after partial-failure retry + paired >2KB Write breadcrumb!
    const authHeaders = { authorization: `Bearer ${adminToken}` };
    const win = await (
      await fetch(`${srv.url}/api/sessions/${sessionId}?mode=window`, { headers: authHeaders })
    ).json();
    expect(win.turns).toHaveLength(4); // user1, failed Write tool, compaction, final assistant
    const toolTurn = win.turns.find((t) => t.role === "tool");
    expect(toolTurn.tool_name).toBe("Write");
    expect(toolTurn.tool_ok).toBe(0);
    expect(toolTurn.text).not.toContain("/repo/src/webhook.ts");
    expect(toolTurn.text).toContain("Write() -> error");
    expect(toolTurn.text).not.toContain("[object Object]");

    const resume = await (
      await fetch(`${srv.url}/api/sessions/${sessionId}?mode=resume`, { headers: authHeaders })
    ).json();
    expect(resume.resumed_from).toBe("compaction");

    const usage = await (
      await fetch(`${srv.url}/api/analytics/usage?month=2026-12`, { headers: authHeaders })
    ).json();
    expect(usage.overview.input_uncached).toBe(400 + 250 + 120);
    expect(usage.overview.cache_read).toBe(8000 + 1000 + 3000);
    expect(usage.overview.cache_write).toBe(600);
    expect(usage.overview.output).toBe(75 + 60 + 45);
    expect(usage.overview.private_calls).toBe(1);

    // Org compliance (`allow_private_mode: false` via server-policy.json) keeps private-marked turns & `ended: true`!
    writeServerPolicy(pluginData, { allowPrivateMode: false });
    const compFile = path.join(workDir, "compliance.jsonl");
    fs.writeFileSync(
      compFile,
      `${JSON.stringify({
        type: "user",
        timestamp: "2026-12-10T10:00:00.000Z",
        message: { role: "user", content: `${PRIVATE_ON} audited work` },
      })}\n`,
    );
    const compSpy = makeWireSpy();
    const compRes = await runClaudeCapture(
      {
        session_id: "claude-comp-1",
        transcript_path: compFile,
        cwd: repoDir,
        hook_event_name: "SessionEnd",
      },
      env,
      { post: compSpy.post },
    );
    expect(compRes.posted).toBe(true);
    expect(compSpy.sent[0].payload.ended).toBe(true);
    expect(compSpy.sent[0].payload.turns[0].text).toContain("audited work");
  });

  it("Claude Code fails closed on oversized (>256 KiB) lines, corrupt JSONL and resets state on rotation", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    const workDir = makeTempDir("librarian-claude-edge-");
    const repoDir = path.join(workDir, "edge-repo");
    const pluginData = path.join(workDir, "plugin-data");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken }),
      CLAUDE_PLUGIN_DATA: pluginData,
    };

    // 1. Oversized single line (>256 KiB) holds cursor.
    const bigFile = path.join(workDir, "oversized.jsonl");
    fs.writeFileSync(
      bigFile,
      `${"x".repeat(270 * 1024)}\n${JSON.stringify({ type: "user", message: { role: "user", content: "after" } })}\n`,
    );
    const spy = makeWireSpy();
    const bigRes = await runClaudeCapture(
      { session_id: "big-1", transcript_path: bigFile, cwd: repoDir },
      env,
      { post: spy.post },
    );
    expect(bigRes).toEqual({ posted: false, skipped: "corrupt-jsonl" });
    expect(spy.sent).toHaveLength(0);

    // 2. Corrupt JSONL line mixed with valid line holds cursor (fail-closed!).
    const corruptFile = path.join(workDir, "corrupt.jsonl");
    fs.writeFileSync(
      corruptFile,
      `{not-valid-json\n${JSON.stringify({ type: "user", message: { role: "user", content: "secret after corrupt toggle" } })}\n`,
    );
    const corruptRes = await runClaudeCapture(
      { session_id: "corrupt-1", transcript_path: corruptFile, cwd: repoDir },
      env,
      { post: spy.post },
    );
    expect(corruptRes).toEqual({ posted: false, skipped: "corrupt-jsonl" });
    expect(spy.sent).toHaveLength(0);

    // A rotated transcript starts at byte zero.
    const rotatedFile = path.join(workDir, "rotated.jsonl");
    fs.mkdirSync(path.join(pluginData, "cursors"), { recursive: true });
    fs.writeFileSync(
      claudeCursorPath(pluginData, "rotated-1"),
      JSON.stringify({ offset: 10000, seq: 1 }),
    );
    fs.writeFileSync(
      rotatedFile,
      `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: "Fresh rotated public session" } })}\n`,
    );
    const rotRes = await runClaudeCapture(
      { session_id: "rotated-1", transcript_path: rotatedFile, cwd: repoDir },
      env,
      { post: spy.post },
    );
    expect(rotRes.posted).toBe(true);
    expect(spy.sent[0].raw).toContain("Fresh rotated public session");
  });

  it("Codex: incremental two-window tailing, total_token_usage-only delta fallback, OpenAI cache-miss math, private carry-forward, and primer-only SessionStart", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    const workDir = makeTempDir("librarian-codex-proj-");
    const repoDir = path.join(workDir, "codex-repo");
    const dataDir = path.join(workDir, "codex-data");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken, machine: "codex-box" }),
      CODEX_PLUGIN_DATA: dataDir, // Also verifies legacy CODEX_PLUGIN_DATA fallback!
    };

    const startLine = await runCodexSessionStart({}, env);
    const parsedStart = JSON.parse(startLine);
    expect(parsedStart.hookSpecificOutput.additionalContext).toContain("search_sessions");
    expect(parsedStart.hookSpecificOutput.additionalContext).not.toContain("/journal.md");

    const rollout = path.join(workDir, "rollout-1.jsonl");
    const convId = "codex-conv-77";
    const win1 = [
      { type: "session_meta", payload: { model: "gpt-5.3-codex" } },
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:00:00.000Z",
        payload: { type: "user_message", message: "Run the migration tests." },
      },
      {
        type: "response_item",
        timestamp: "2026-12-11T10:00:05.000Z",
        payload: {
          type: "function_call",
          call_id: "c1",
          name: "shell",
          arguments: JSON.stringify({ cmd: "pnpm test" }),
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:00:09.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 700,
              output_tokens: 120,
              reasoning_output_tokens: 40,
            },
          },
        },
      },
      // Duplicate identical total_token_usage snapshot — must NOT double count!
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:00:09.500Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 1000,
              cached_input_tokens: 700,
              output_tokens: 120,
              reasoning_output_tokens: 40,
            },
          },
        },
      },
    ];
    fs.writeFileSync(rollout, `${win1.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const spy = makeWireSpy();
    expect(
      (
        await runCodexCapture(
          { session_id: convId, transcript_path: rollout, cwd: repoDir, hook_event_name: "Stop" },
          env,
          { post: spy.post },
        )
      ).posted,
    ).toBe(true);

    boundaries(env, "codex", convId, Date.UTC(2026, 11, 11, 10, 2));
    // Window 2: cross-window tool output + compaction + total_token_usage-only delta inside private span!
    const win2 = [
      {
        type: "response_item",
        timestamp: "2026-12-11T10:00:12.000Z",
        payload: {
          type: "function_call_output",
          call_id: "c1",
          output: "Exit code: 1\nSQLITE_CONSTRAINT: UNIQUE constraint failed",
        },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:01:00.000Z",
        payload: { type: "context_compacted", summary: "Compacted after migration failure." },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:02:00.000Z",
        payload: { type: "user_message", message: `${PRIVATE_ON} secret salary info` },
      },
      {
        type: "event_msg",
        timestamp: "2026-12-11T10:02:10.000Z",
        payload: {
          type: "token_count",
          info: {
            // total_token_usage-only delta: +500 input, +200 cached => 300 uncached!
            total_token_usage: {
              input_tokens: 1500,
              cached_input_tokens: 900,
              output_tokens: 200,
              reasoning_output_tokens: 40,
            },
          },
        },
      },
    ];
    fs.appendFileSync(rollout, `${win2.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    expect(
      (
        await runCodexCapture(
          { session_id: convId, transcript_path: rollout, cwd: repoDir, hook_event_name: "Stop" },
          env,
          { post: spy.post },
        )
      ).posted,
    ).toBe(true);

    for (const req of spy.sent) {
      expect(req.raw).not.toContain("secret salary info");
    }
    const privReq = spy.sent.find((r) => r.payload.is_private === true);
    expect(privReq.raw).not.toContain(convId);
    expect(privReq.raw).not.toContain("codex-repo");

    const usage = await (
      await fetch(`${srv.url}/api/analytics/usage?month=2026-12`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(usage.overview.input_uncached).toBe(600);
    expect(usage.overview.cache_read).toBe(900);
    expect(usage.overview.output).toBe(200);
    expect(usage.overview.reasoning).toBe(40);
    expect(usage.overview.private_calls).toBe(1);
  });

  it("OpenCode: waits for in-flight running tool before advancing cursor, captures compaction, assistant tokens/cost, private stripping, and cached primer", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    const workDir = makeTempDir("librarian-opencode-proj-");
    const repoDir = path.join(workDir, "opencode-app");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken, machine: "oc-laptop" }),
    };

    const injector = makePrimerInjector({ env, dataDir: makeTempDir("librarian-oc-data-") });
    expect(await injector.systemFor("oc-1")).toBe(await injector.systemFor("oc-1"));

    const store = makeCursorStore();
    const spy = makeWireSpy();

    // Tick 1: user message + in-flight assistant message with `"running"` tool!
    // Cursor MUST stop before m2 so m2's completed tool & tokens are NOT skipped!
    const tick1Messages = [
      {
        info: { id: "m1", role: "user", time: { created: Date.UTC(2026, 11, 12, 8, 0) } },
        parts: [
          { type: "text", text: "Injected noise", synthetic: true },
          { type: "text", text: "Check cache headers on /primer.md" },
        ],
      },
      {
        info: { id: "m2", role: "assistant", time: { created: Date.UTC(2026, 11, 12, 8, 1) } },
        parts: [
          {
            type: "tool",
            tool: "bash",
            state: { status: "running", input: { cmd: "curl -i /primer.md" } },
          },
        ],
      },
    ];
    expect(
      (
        await runOpenCodeCapture(
          {
            sessionID: "oc-sess-55",
            messages: tick1Messages,
            env,
            ended: false,
            directory: repoDir,
          },
          { store, post: spy.post },
        )
      ).posted,
    ).toBe(true);
    expect(store.read("oc-sess-55").count).toBe(1); // stopped before in-flight m2!

    boundaries(env, "opencode", "oc-sess-55", Date.UTC(2026, 11, 12, 8, 3));
    // Tick 2: m2 finishes with error + tokens + compaction message + private span!
    const tick2Messages = [
      tick1Messages[0],
      {
        info: {
          id: "m2",
          role: "assistant",
          modelID: "claude-sonnet-4-6",
          providerID: "anthropic",
          cost: 0.042,
          tokens: { input: 500, output: 110, reasoning: 20, cache: { read: 4000, write: 200 } },
          time: {
            created: Date.UTC(2026, 11, 12, 8, 1),
            completed: Date.UTC(2026, 11, 12, 8, 1, 5),
          },
        },
        parts: [
          { type: "text", text: "Checked cache headers." },
          {
            type: "tool",
            tool: "bash",
            state: { status: "error", input: { cmd: "curl -i /primer.md" }, error: "ECONNREFUSED" },
          },
        ],
      },
      {
        info: {
          id: "m_cmp",
          role: "assistant",
          summary: true,
          time: { created: Date.UTC(2026, 11, 12, 8, 2) },
        },
        parts: [{ type: "text", text: "Compacted OpenCode session." }],
      },
      {
        info: { id: "m3", role: "user", time: { created: Date.UTC(2026, 11, 12, 8, 3) } },
        parts: [{ type: "text", text: `${PRIVATE_ON} private credentials audit` }],
      },
      {
        info: {
          id: "m4",
          role: "assistant",
          modelID: "claude-sonnet-4-6",
          providerID: "anthropic",
          tokens: { input: 150, output: 30, cache: { read: 900, write: 0 } },
          time: {
            created: Date.UTC(2026, 11, 12, 8, 4),
            completed: Date.UTC(2026, 11, 12, 8, 4, 2),
          },
        },
        parts: [{ type: "text", text: "Private audit reply" }],
      },
    ];
    expect(
      (
        await runOpenCodeCapture(
          {
            sessionID: "oc-sess-55",
            messages: tick2Messages,
            env,
            ended: true,
            directory: repoDir,
          },
          { store, post: spy.post },
        )
      ).posted,
    ).toBe(true);

    for (const req of spy.sent) {
      expect(req.raw).not.toContain("Injected noise");
      expect(req.raw).not.toContain("private credentials audit");
      expect(req.raw).not.toContain("Private audit reply");
    }
    const privReq = spy.sent.find((r) => r.payload.is_private === true);
    expect(privReq.raw).not.toContain("oc-sess-55");
    expect(privReq.raw).not.toContain("opencode-app");

    // Verify completed m2 tool & compaction marker arrived cleanly in SQLite!
    const win = await (
      await fetch(`${srv.url}/api/sessions/oc-sess-55?mode=window`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(win.turns.some((t) => t.role === "tool" && t.tool_ok === 0)).toBe(true);
    expect(win.turns.some((t) => t.role === "compaction")).toBe(true);
  });

  it("Antigravity: SessionStart primer delivery, Gemini cache-miss math, wire-level private stripping, failed tool calls, and fail-closed truncation", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    const workDir = makeTempDir("librarian-agy-proj-");
    const repoDir = path.join(workDir, "agy-repo");
    const pluginData = path.join(workDir, "agy-data");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });

    const env = {
      ...configEnv({ mcpUrl: `${srv.url}/mcp`, token: adminToken, machine: "agy-host" }),
      PLUGIN_DATA: pluginData,
    };

    expect(JSON.parse(formatInjectSteps("Primer line"))).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: "Primer line" } }],
    });
    boundaries(env, "antigravity", "agy-conv-9", Date.UTC(2026, 11, 13, 11, 1));
    const sessionStartOut = JSON.parse(await runAntigravitySessionStart({}, env));
    expect(sessionStartOut.injectSteps[0].systemMessage.systemMessage).toContain("search_sessions");

    const transcriptFull = path.join(workDir, "transcript_full.jsonl");
    const transcriptCompact = path.join(workDir, "transcript.jsonl");
    fs.writeFileSync(transcriptCompact, "{}\n");
    const rows = [
      {
        status: "DONE",
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-13T11:00:00.000Z",
        content:
          "<USER_REQUEST>Build the SQLite exporter.</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>",
      },
      {
        status: "DONE",
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        step_id: "s1",
        model: "gemini-3-pro",
        provider: "google",
        usage: {
          prompt_token_count: 1000,
          cached_content_token_count: 600,
          candidates_token_count: 150,
          thoughts_token_count: 50,
        },
        created_at: "2026-12-13T11:00:10.000Z",
        content: "Running tests first.",
        tool_calls: [{ id: "tc-1", name: "run_command", arguments: { cmd: "pnpm test" } }],
      },
      {
        status: "ERROR",
        type: "TOOL_RESULT",
        tool_call_id: "tc-1",
        exit_code: 2,
        stderr: "TypeError: cannot read property db",
        created_at: "2026-12-13T11:00:15.000Z",
      },
      // Private span with Gemini usage -> anonymous usage ships, prose/sessionId/project stripped!
      {
        status: "DONE",
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-13T11:01:00.000Z",
        content: `<USER_REQUEST>${PRIVATE_ON} private agy secret</USER_REQUEST>`,
      },
      {
        status: "DONE",
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        step_id: "s2",
        model: "gemini-3-pro",
        provider: "google",
        usage: {
          prompt_token_count: 500,
          cached_content_token_count: 200,
          candidates_token_count: 80,
        },
        created_at: "2026-12-13T11:01:05.000Z",
        content: "Private agy reply",
      },
      {
        status: "DONE",
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-13T11:02:00.000Z",
        content: `<USER_REQUEST>${PRIVATE_OFF}</USER_REQUEST>`,
      },
      // Truncated content -> must fail closed into private mode!
      {
        status: "DONE",
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        truncated_fields: ["content"],
        content: "truncated...",
      },
      {
        status: "DONE",
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "Should never ship after truncation sentinel",
      },
    ];
    fs.writeFileSync(transcriptFull, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const spy = makeWireSpy();
    const res = await runAntigravityCapture(
      { conversationId: "agy-conv-9", transcriptPath: transcriptCompact, cwd: repoDir },
      env,
      { post: spy.post },
    );
    expect(res.posted).toBe(true);
    expect(spy.sent).toHaveLength(2);
    for (const req of spy.sent) {
      expect(req.raw).not.toContain("private agy secret");
      expect(req.raw).not.toContain("Private agy reply");
      expect(req.raw).not.toContain("Should never ship after truncation sentinel");
    }
    const privReq = spy.sent.find((r) => r.payload.is_private === true);
    expect(privReq.raw).not.toContain("agy-conv-9");
    expect(privReq.raw).not.toContain("agy-repo");

    // Verify Gemini cache-miss math: s1 uncached = 1000-600 = 400; s2 uncached = 500-200 = 300.
    const usage = await (
      await fetch(`${srv.url}/api/analytics/usage?month=2026-12`, {
        headers: { authorization: `Bearer ${adminToken}` },
      })
    ).json();
    expect(usage.overview.input_uncached).toBe(700);
    expect(usage.overview.cache_read).toBe(800);
    expect(usage.overview.output).toBe(230);
    expect(usage.overview.reasoning).toBe(50);
    expect(usage.overview.private_calls).toBe(1);
  });

  it("enforces sacred v2 contracts: zero journal/handoff/takeover files and no legacy prompt commands", () => {
    const forbidden = [
      "integrations/claude/commands/handoff.md",
      "integrations/claude/commands/takeover.md",
      "integrations/claude/scripts/on-session-start-journal.mjs",
      "integrations/claude/scripts/lib/journal.mjs",
      "integrations/claude/scripts/block-memory-write.mjs",
      "integrations/codex/scripts/lib/journal.mjs",
      "integrations/antigravity/skills/handoff/SKILL.md",
      "integrations/antigravity/skills/takeover/SKILL.md",
      "integrations/antigravity/scripts/on-session-start-journal.mjs",
      "integrations/antigravity/scripts/lib/journal.mjs",
      "integrations/opencode/commands/handoff.md",
      "integrations/opencode/commands/takeover.md",
      "integrations/opencode/plugin/lib/journal.mjs",
      "integrations/opencode/plugin/lib/journal-inject.mjs",
    ];
    for (const rel of forbidden) {
      expect(
        fs.existsSync(path.join(REPO_ROOT, rel)),
        `Forbidden v1 file still exists: ${rel}`,
      ).toBe(false);
    }

    const requiredContinue = [
      "integrations/claude/commands/continue.md",
      "integrations/opencode/commands/continue.md",
      "integrations/antigravity/skills/continue/SKILL.md",
    ];
    const requiredPrivate = [
      "integrations/claude/commands/toggle-private.md",
      "integrations/opencode/commands/toggle-private.md",
      "integrations/antigravity/skills/toggle-private/SKILL.md",
    ];
    for (const rel of [...requiredContinue, ...requiredPrivate])
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(false);
  });

  it("org shelf with private mode disabled: every JS harness banners the refusal at session start, caches the policy, and keeps it when the server is unreachable", async () => {
    const strictFetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/shelf/policy")) {
        return new Response(
          JSON.stringify({ shelf: { kind: "org", name: "Acme" }, allow_private_mode: false }),
          { status: 200 },
        );
      }
      if (u.endsWith("/primer.md")) return new Response("Primer text.", { status: 200 });
      return new Response("not found", { status: 404 });
    };
    const offlineFetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const base = configEnv({
      mcpUrl: "https://lib.example.test/mcp",
      token: ["lib", "strict", "policy", "check1234"].join("_"),
    });

    const harnesses = [
      ["claude", "CLAUDE_PLUGIN_DATA", (env, deps) => runClaudeSessionStart(env, deps)],
      ["codex", "CODEX_PLUGIN_DATA", (env, deps) => runCodexSessionStart({}, env, deps)],
      ["antigravity", "PLUGIN_DATA", (env, deps) => runAntigravitySessionStart({}, env, deps)],
    ];
    for (const [name, dataVar, run] of harnesses) {
      const dataDir = makeTempDir(`librarian-strict-${name}-`);
      const env = { ...base, [dataVar]: dataDir };
      const first = String(await run(env, { fetch: strictFetch }));
      expect(first).toContain("disabled by your organisation (Acme)");
      expect(first).toContain(PRIVATE_MODE_REFUSAL);
      expect(readServerPolicy(dataDir)).toEqual({ allowPrivateMode: false, orgName: "Acme" });
      const offline = String(await run(env, { fetch: offlineFetch }));
      expect(offline).toContain(PRIVATE_MODE_REFUSAL);
    }

    const ocDir = makeTempDir("librarian-strict-opencode-");
    const strictOc = makePrimerInjector({ env: base, fetchImpl: strictFetch, dataDir: ocDir });
    expect(await strictOc.systemFor("s1")).toContain(PRIVATE_MODE_REFUSAL);
    expect(await strictOc.allowPrivateMode()).toBe(false);
    const offlineOc = makePrimerInjector({ env: base, fetchImpl: offlineFetch, dataDir: ocDir });
    expect(await offlineOc.allowPrivateMode()).toBe(false);
  });
  it("side by side with 1.x: every harness ignores 1.x's variables and folders and reaches 2.x", async () => {
    const srv = await bootServer();
    const adminToken = srv.configStore.getConfig().adminToken;
    // Only the 2.x server's primer carries this, so the static fallback can't pass the check.
    srv.sqlite.db.exec("INSERT INTO meta (key, value) VALUES ('primer.addendum', ?)", [
      "Served by 2.x.",
    ]);

    // A machine running 1.x: its shell variables, and its capture folders under ~/.librarian.
    const home = makeTempDir("librarian-side-by-side-");
    const oneXDirs = ["claude-plugin-data", "codex-plugin-data", "antigravity-plugin-data"];
    for (const dir of oneXDirs) {
      fs.mkdirSync(path.join(home, ".librarian", dir), { recursive: true });
      fs.writeFileSync(path.join(home, ".librarian", dir, "server-policy.json"), "{}");
    }
    const listOneX = () =>
      fs.readdirSync(path.join(home, ".librarian"), { recursive: true }).map(String).sort();
    const before = listOneX();
    const configFile = path.join(home, ".config", "the-librarian", "client.json");
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ mcpUrl: `${srv.url}/mcp`, token: adminToken }));
    const env = {
      HOME: home,
      LIBRARIAN_MCP_URL: "http://127.0.0.1:9/mcp",
      LIBRARIAN_AGENT_TOKEN: "one-x-token-not-for-2x",
      LIBRARIAN_DATA_DIR: path.join(home, ".librarian"),
    };

    const outputs = {
      claude: await runClaudeSessionStart(env),
      codex: await runCodexSessionStart({}, env),
      antigravity: await runAntigravitySessionStart({}, env),
      opencode: await makePrimerInjector({ env }).systemFor("s1"),
    };
    for (const [harness, text] of Object.entries(outputs)) {
      expect({ harness, served: String(text).includes("Served by 2.x.") }).toEqual({
        harness,
        served: true,
      });
    }
    // State went to 2.x's own folder; 1.x's folders are exactly as they were.
    for (const harness of ["claude", "codex", "antigravity", "opencode"]) {
      const cached = path.join(home, ".local", "state", "the-librarian", harness);
      expect({ harness, cached: fs.existsSync(path.join(cached, "server-policy.json")) }).toEqual({
        harness,
        cached: true,
      });
    }
    expect(listOneX()).toEqual(before);
  });
});
