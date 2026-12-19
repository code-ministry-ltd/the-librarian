import { boundaries } from "./privacy-fixture.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it } from "vitest";
import { privacyHistory } from "../src/import/capture-helpers.mjs";
import { runCli, runImport, writeClientConfig } from "../src/index.js";

describe("librarian import — all 8 harnesses -> real v2 server-node + SQLite (Layer 3)", () => {
  const tempDirs: string[] = [];
  const servers: RunningLibrarianServer[] = [];

  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.close();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("only toggles the identified shell session and rejects ambiguous or argument-based requests", async () => {
    const home = makeTempDir("lib-shell-");
    const srv = await startLibrarianServer({
      dataDir: makeTempDir("lib-server-"),
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const env = { HOME: home };
    writeClientConfig(
      {
        version: 2,
        mode: "remote",
        mcpUrl: srv.url + "/mcp",
        token: srv.configStore.getConfig().adminToken,
        machine: "test",
        wiredHarnesses: [],
        updatedAt: new Date().toISOString(),
      },
      env,
    );
    const lines: string[] = [];
    const run = (bindings: NodeJS.ProcessEnv, args = ["private"]) =>
      runCli(args, {
        env: { ...env, ...bindings },
        writeOut: (s) => lines.push(s),
        writeErr: (s) => lines.push(s),
      });
    expect(await run({})).toBe(1);
    expect(
      await run({ OPENCODE_SESSION_ID: "first", LIBRARIAN_OPENCODE_SESSION_ID: "other" }),
    ).toBe(1);
    expect(await run({ OPENCODE_SESSION_ID: "native" })).toBe(0);
    expect(privacyHistory(env, "opencode", "native")).toHaveLength(1);
    expect(await run({ CODEX_THREAD_ID: "one", CLAUDE_CODE_SESSION_ID: "two" })).toBe(1);
    expect(await run({ CODEX_THREAD_ID: "one" }, ["private", "on"])).toBe(1);
    for (const [h, key] of [
      ["codex", "CODEX_THREAD_ID"],
      ["claude", "CLAUDE_CODE_SESSION_ID"],
      ["antigravity", "ANTIGRAVITY_CONVERSATION_ID"],
      ["opencode", "LIBRARIAN_OPENCODE_SESSION_ID"],
    ] as const) {
      expect(await run({ [key]: "one" })).toBe(0);
      expect(lines.at(-1)).toContain("now ON");
      expect(privacyHistory(env, h, "one")).toHaveLength(1);
      expect(privacyHistory(env, h, "two")).toEqual([]);
      expect(await run({ [key]: "one" })).toBe(0);
      expect(lines.at(-1)).toContain("now OFF");
      expect(privacyHistory(env, h, "one")).toHaveLength(2);
    }
  });

  it("imports public turns around a legacy private marker span without uploading the span", async () => {
    const home = makeTempDir("librarian-imp-legacy-private-");
    const dataDir = makeTempDir("librarian-imp-legacy-private-db-");
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
    };
    const sessionId = "f41f0da4-7188-4db9-a171-ea581cde48f2";
    const repo = path.join(home, "work", "legacy-private");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const project = path.join(home, ".claude", "projects", "legacy-private");
    fs.mkdirSync(project, { recursive: true });
    const transcript = path.join(project, `${sessionId}.jsonl`);
    fs.writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-12T10:00:00Z",
          message: { role: "user", content: "Public question" },
        }),
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-12T10:00:01Z",
          message: { role: "user", content: "[librarian:private=on] private prompt" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: repo,
          timestamp: "2026-12-12T10:00:02Z",
          message: {
            id: "msg_private_import_fixture",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: "private reply" },
              { type: "tool_use", id: "private_tool", name: "bash", input: { command: "private" } },
            ],
            usage: { input_tokens: 30, output_tokens: 12 },
          },
        }),
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-12T10:00:03Z",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "private_tool", content: "private tool output" },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-12T10:00:04Z",
          message: { role: "user", content: "[librarian:private=off]" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: repo,
          timestamp: "2026-12-12T10:00:05Z",
          message: { role: "assistant", content: [{ type: "text", text: "Public answer" }] },
        }),
      ].join("\n") + "\n",
    );
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(transcript, oldTime, oldTime);

    const summary = await runImport({
      env,
      machine: "fixture-machine",
      harnesses: ["claude"],
      direct: true,
      dataDir,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(summary.exitCode).toBe(0);
    expect(summary.sessionsImported).toBe(1);
    expect(summary.turnsImported).toBe(2);
    expect(summary.usageImported).toBe(0);
    expect(summary.privateUsageImported).toBe(1);

    const { openNodeSqliteDb } = await import("@the-librarian/server-node");
    const dbHandle = openNodeSqliteDb(path.join(dataDir, "librarian.sqlite"));
    try {
      const turns = dbHandle.db.exec(
        "SELECT seq, text FROM turns WHERE session_id = ? ORDER BY seq",
        [sessionId],
      );
      expect(turns.rows).toEqual([
        { seq: 1, text: "Public question" },
        { seq: 2, text: "Public answer" },
      ]);
      const leakedTool = dbHandle.db.exec(
        "SELECT COUNT(*) AS c FROM turns WHERE session_id = ? AND text LIKE '%private tool output%'",
        [sessionId],
      );
      expect(Number(leakedTool.rows[0]?.c ?? 0)).toBe(0);
      const usage = dbHandle.db.exec(
        "SELECT id, session_id, is_private FROM usage_events WHERE harness = 'claude'",
      );
      expect(usage.rows).toHaveLength(1);
      expect(usage.rows[0]).toMatchObject({ session_id: null, is_private: 1 });
      expect(String(usage.rows[0]?.id)).toMatch(/^priv:/);
    } finally {
      dbHandle.close();
    }
  });

  it("imports turns, failed tool breadcrumbs, compaction markers, and historical usage across all 8 harnesses idempotently while enforcing redaction, privacy, and .librarianignore", async () => {
    const srvDir = makeTempDir("librarian-imp-srv-");
    const srv = await startLibrarianServer({
      dataDir: srvDir,
      host: "127.0.0.1",
      port: 0,
      maintenanceIntervalMs: 0,
    });
    servers.push(srv);
    const adminToken = srv.configStore.getConfig().adminToken;

    const home = makeTempDir("librarian-imp-home-");
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      HERMES_HOME: path.join(home, ".hermes"),
      AVN_HOME: path.join(home, ".aeven"),
      DSH_HOME: path.join(home, ".dsh"),
    };
    writeClientConfig(
      {
        version: 2,
        mode: "local",
        mcpUrl: `${srv.url}/mcp`,
        token: adminToken,
        machine: "laptop-1",
        wiredHarnesses: [],
        updatedAt: "2026-12-14T10:00:00.000Z",
      },
      env,
    );

    const repo = path.join(home, "work", "alpha-app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const ignoredRepo = path.join(home, "work", "secret-client");
    fs.mkdirSync(path.join(ignoredRepo, ".git"), { recursive: true });
    fs.writeFileSync(path.join(ignoredRepo, ".librarianignore"), "*\n");

    const fakeSecret = ["sk", "proj", "importtest9876543210abcdef"].join("-");
    const claudeUuid = "11111111-2222-4333-8444-555555555555";

    boundaries(env, "claude", claudeUuid, Date.UTC(2026, 11, 10, 9, 2));
    // 1. Claude Code (UUID preserved, Anthropic usage, failed tool, compaction, secret, private span + ignored repo).
    const claudeProj = path.join(home, ".claude", "projects", "alpha-app");
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, `${claudeUuid}.jsonl`),
      [
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-10T09:00:00Z",
          message: { role: "user", content: `Fix auth using ${fakeSecret}` },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: repo,
          timestamp: "2026-12-10T09:00:05Z",
          message: {
            id: "msg_c1",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [
              { type: "text", text: "Running test suite." },
              { type: "tool_use", id: "tu1", name: "bash", input: { command: "pnpm test" } },
            ],
            usage: {
              input_tokens: 400,
              cache_read_input_tokens: 1600,
              cache_creation_input_tokens: 100,
              output_tokens: 80,
            },
          },
        }),
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-10T09:00:07Z",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu1",
                is_error: true,
                content: "Error: ECONNREFUSED",
              },
            ],
          },
        }),
        JSON.stringify({
          type: "summary",
          cwd: repo,
          timestamp: "2026-12-10T09:01:00Z",
          summary: "Compacted auth debugging.",
        }),
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-10T09:02:00Z",
          message: { role: "user", content: "[librarian:private=on] Private medical details" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: repo,
          timestamp: "2026-12-10T09:02:05Z",
          message: {
            id: "msg_c_priv",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Private reply" }],
            usage: { input_tokens: 300, output_tokens: 50 },
          },
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(claudeProj, "22222222-2222-4333-8444-555555555555.jsonl"),
      JSON.stringify({
        type: "user",
        cwd: ignoredRepo,
        timestamp: "2026-12-10T10:00:00Z",
        message: { role: "user", content: "Never import ignored repo" },
      }) + "\n",
    );

    // 2. Codex (token_count OpenAI cache-miss math + tool + compaction).
    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "10");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "rollout-1.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-10T11:00:00Z",
          payload: { id: "codex-s1", cwd: repo, model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T11:00:01Z",
          payload: { type: "user_message", message: "Refactor router" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-10T11:00:03Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 1000,
                cached_input_tokens: 700,
                output_tokens: 120,
                reasoning_output_tokens: 30,
              },
            },
          },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-12-10T11:00:04Z",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Router refactored." }],
          },
        }),
      ].join("\n") + "\n",
    );

    // 3. Pi (usage + cost.total + toolCall/toolResult).
    const piDir = path.join(home, ".pi", "agent", "sessions", "alpha");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "20261210_pi1.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-sess-1", cwd: repo }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-10T12:00:00Z",
          message: { role: "user", content: "Check Marvin VRAM" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-10T12:00:02Z",
          message: {
            id: "pi_m1",
            role: "assistant",
            provider: "llama-swap",
            model: "qwen3.8-flash-next",
            content: [{ type: "text", text: "VRAM looks good." }],
            usage: { input: 200, cacheRead: 800, cacheWrite: 0, output: 40, cost: { total: 0 } },
          },
        }),
      ].join("\n") + "\n",
    );

    // 4. OpenCode (real SQLite opencode.db with tokens + cost + tool part).
    const { DatabaseSync } = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (p: string) => { exec: (sql: string) => void; close: () => void };
    };
    const ocDir = path.join(home, ".local", "share", "opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const ocDb = new DatabaseSync(path.join(ocDir, "opencode.db"));
    const ocTs1 = Date.UTC(2026, 11, 10, 13, 0, 0);
    const ocTs2 = Date.UTC(2026, 11, 10, 13, 0, 5);
    ocDb.exec(`
      CREATE TABLE session (id TEXT, parent_id TEXT, directory TEXT);
      CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
      INSERT INTO session VALUES ('oc-s1', NULL, '${repo.replace(/'/g, "''")}');
      INSERT INTO message VALUES ('oc-m1', 'oc-s1', ${ocTs1}, '{"role":"user","time":{"created":${ocTs1}}}');
      INSERT INTO part VALUES ('p1', 'oc-s1', 'oc-m1', ${ocTs1}, '{"type":"text","text":"Check OpenCode build"}');
      INSERT INTO message VALUES ('oc-m2', 'oc-s1', ${ocTs2}, '{"role":"assistant","providerID":"anthropic","modelID":"claude-sonnet-4-6","cost":0.005,"tokens":{"input":250,"output":60,"reasoning":0,"cache":{"read":500,"write":0}},"time":{"created":${ocTs2}}}');
      INSERT INTO part VALUES ('p2', 'oc-s1', 'oc-m2', ${ocTs2}, '{"type":"text","text":"OpenCode build green."}');
    `);
    ocDb.close();

    // 5. Hermes (real SQLite state.db).
    fs.mkdirSync(path.join(home, ".hermes"), { recursive: true });
    const hDb = new DatabaseSync(path.join(home, ".hermes", "state.db"));
    hDb.exec(`
      CREATE TABLE sessions (id TEXT, git_repo_root TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL, _compressed_summary INTEGER);
      INSERT INTO sessions VALUES ('hermes-s1', '${repo.replace(/'/g, "''")}');
      INSERT INTO messages VALUES (1, 'hermes-s1', 'user', 'Hermes check', 1765375200, 0);
      INSERT INTO messages VALUES (2, 'hermes-s1', 'assistant', 'Hermes ok', 1765375205, 0);
    `);
    hDb.close();

    // 6. Antigravity (transcript_full.jsonl).
    const agDir = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      "ag-conv-1",
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(agDir, { recursive: true });
    fs.writeFileSync(
      path.join(agDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          timestamp: "2026-12-10T15:00:00Z",
          content: "Antigravity task",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          timestamp: "2026-12-10T15:00:05Z",
          content: "Antigravity done.",
        }),
      ].join("\n") + "\n",
    );

    // 7 & 8. Aeven (.jsonl) & DeepSeek Harness (.jsonl.gz).
    const avnDir = path.join(home, ".aeven", "sessions");
    const dshDir = path.join(home, ".dsh", "sessions");
    fs.mkdirSync(avnDir, { recursive: true });
    fs.mkdirSync(dshDir, { recursive: true });
    fs.writeFileSync(
      path.join(avnDir, "avn-s1.jsonl"),
      [
        JSON.stringify({ type: "session/header", time: 1765382400000, data: { cwd: repo } }),
        JSON.stringify({
          type: "user/message",
          time: 1765382401000,
          data: { content: [{ type: "text", text: "Aeven prompt" }] },
        }),
        JSON.stringify({
          type: "assistant/message",
          time: 1765382402000,
          data: { message: { content: [{ type: "text", text: "Aeven reply" }] } },
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(dshDir, "dsh-s1.jsonl.gz"),
      zlib.gzipSync(
        [
          JSON.stringify({ type: "session/header", time: 1765386000000, data: { cwd: repo } }),
          JSON.stringify({
            type: "user/message",
            time: 1765386001000,
            data: { content: [{ type: "text", text: "DSH prompt" }] },
          }),
          JSON.stringify({
            type: "assistant/message",
            time: 1765386002000,
            data: { message: { content: [{ type: "text", text: "DSH reply" }] } },
          }),
        ].join("\n") + "\n",
      ),
    );

    const out: string[] = [];
    const first = await runImport({
      env,
      machine: "laptop-1",
      writeOut: (l) => out.push(l),
      writeErr: (l) => out.push(`ERR:${l}`),
    });
    expect(first.exitCode).toBe(0);
    expect(first.sessionsImported).toBe(8);
    expect(first.skippedIgnored).toBe(1);
    expect(first.usageImported).toBe(4); // claude + codex + pi + opencode
    expect(first.privateUsageImported).toBe(1); // claude private span

    // Re-running import is 100% idempotent (zero duplicate turns or usage!).
    const second = await runImport({
      env,
      machine: "laptop-1",
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(second.exitCode).toBe(0);

    const authHeaders = { authorization: `Bearer ${adminToken}` };
    const sessList = (await (
      await fetch(`${srv.url}/api/sessions?limit=20`, { headers: authHeaders })
    ).json()) as { sessions: Array<{ session_id: string; harness: string }> };
    expect(sessList.sessions).toHaveLength(8);
    // UUID stayed canonical; non-UUIDs got namespaced `<harness>:<machine>:<id>`.
    expect(sessList.sessions.some((s) => s.session_id === claudeUuid)).toBe(true);
    expect(sessList.sessions.some((s) => s.session_id === "codex:laptop-1:codex-s1")).toBe(true);

    // Check Claude session turns: redacted secret, failed tool breadcrumb, compaction, zero private prose, zero duplicates!
    const claudeDetail = (await (
      await fetch(`${srv.url}/api/sessions/${claudeUuid}?mode=window&limit=50`, {
        headers: authHeaders,
      })
    ).json()) as { turns: Array<{ role: string; text: string; tool_ok: number | null }> };
    expect(claudeDetail.turns).toHaveLength(4); // user, assistant, failed tool, compaction
    const allClaudeText = claudeDetail.turns.map((t) => t.text).join("\n");
    expect(allClaudeText).not.toContain(fakeSecret);
    expect(allClaudeText).toContain("[REDACTED:");
    expect(allClaudeText).not.toContain("Private medical details");
    expect(claudeDetail.turns.find((t) => t.role === "tool")?.tool_ok).toBe(0);

    // Check historical usage_daily rollups (400+300+300+200+250 = 1450 uncached; 1 private call!).
    const usageRes = (await (
      await fetch(`${srv.url}/api/analytics/usage?month=2026-12`, { headers: authHeaders })
    ).json()) as {
      overview: {
        input_uncached: number;
        cache_read: number;
        output: number;
        private_calls: number;
      };
    };
    expect(usageRes.overview).toMatchObject({
      input_uncached: 1450,
      cache_read: 3600, // 1600 + 700 + 800 + 500
      output: 350, // 80 + 50 + 120 + 40 + 60
      private_calls: 1,
    });
  });

  it("supports --direct, --dry-run, --since, HTTP upload errors (exitCode 1), same-message private tool suppression, Codex token_count dedup, Antigravity truncation/created_at/global ignore, and >500-turn chunking", async () => {
    const home = makeTempDir("librarian-imp-edge-");
    const directDataDir = makeTempDir("librarian-imp-direct-");
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      HERMES_HOME: path.join(home, ".hermes"),
      AVN_HOME: path.join(home, ".aeven"),
      DSH_HOME: path.join(home, ".dsh"),
    };
    const repo = path.join(home, "work", "edge-repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

    boundaries(
      env,
      "claude",
      "33333333-2222-4333-8444-555555555555",
      Date.UTC(2026, 11, 11, 10),
      Date.UTC(2026, 11, 11, 10, 0, 2),
    );
    // Claude session: same-message `[librarian:private=on]` + tool_result (tool MUST NOT leak!),
    // then `[librarian:private=off]` resuming public, plus >500 turns to exercise chunking!
    const claudeProj = path.join(home, ".claude", "projects", "edge");
    fs.mkdirSync(claudeProj, { recursive: true });
    const bigLines: string[] = [
      JSON.stringify({
        type: "assistant",
        cwd: repo,
        timestamp: "2026-12-11T10:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "priv-tu",
              name: "bash",
              input: { command: "cat /etc/shadow" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        cwd: repo,
        timestamp: "2026-12-11T10:00:01Z",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "priv-tu", content: "SUPER_PRIVATE_TOOL_OUT" },
            { type: "text", text: "[librarian:private=on] private with tool" },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        cwd: repo,
        timestamp: "2026-12-11T10:00:02Z",
        message: { role: "user", content: "[librarian:private=off]" },
      }),
    ];
    for (let i = 0; i < 505; i++) {
      bigLines.push(
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: new Date(Date.UTC(2026, 11, 11, 10, 1, 0) + i * 1000).toISOString(),
          message: { role: "user", content: `Bulk turn ${i + 1}` },
        }),
      );
    }
    fs.writeFileSync(
      path.join(claudeProj, "33333333-2222-4333-8444-555555555555.jsonl"),
      `${bigLines.join("\n")}\n`,
    );

    // Codex session with duplicate total_token_usage snapshots (must NOT double count) + custom_tool_call + compacted.
    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "11");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "rollout-dedup.jsonl"),
      [
        JSON.stringify({
          type: "session_meta",
          timestamp: "2026-12-11T11:00:00Z",
          payload: { id: "cdx-dedup", cwd: repo, model: "gpt-5.3-codex" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-11T11:00:01Z",
          payload: { type: "user_message", message: "Run check" },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-11T11:00:02Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 0,
              },
              last_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 0,
              },
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-11T11:00:03Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 0,
              },
              last_token_usage: {
                input_tokens: 500,
                cached_input_tokens: 100,
                output_tokens: 50,
                reasoning_output_tokens: 0,
              },
            },
          },
        }),
        JSON.stringify({ type: "compacted", timestamp: "2026-12-11T11:00:04Z" }),
      ].join("\n") + "\n",
    );

    // Antigravity compact transcript with created_at + <USER_REQUEST> + truncated_fields fail-closed!
    const agDir = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      "ag-trunc",
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(agDir, { recursive: true });
    fs.writeFileSync(
      path.join(agDir, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: "2026-12-01T08:00:00Z",
          content: "<USER_REQUEST>Public opener</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T08:00:05Z",
          content: "Truncated...",
          truncated_fields: ["content"],
        }),
        JSON.stringify({
          type: "USER_INPUT",
          source: "USER_EXPLICIT",
          created_at: "2026-12-01T08:00:10Z",
          content: "AFTER_TRUNCATION_STAYS_PUBLIC",
        }),
      ].join("\n") + "\n",
    );

    // 1. --dry-run scans without writing SQLite.
    const dryRes = await runImport({
      env,
      harnesses: ["claude", "codex", "antigravity"],
      dryRun: true,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(dryRes.exitCode).toBe(0);
    expect(dryRes.sessionsScanned).toBe(3);
    expect(dryRes.sessionsImported).toBe(0);
    expect(dryRes.usageImported).toBe(1); // Codex duplicate snapshot deduplicated!

    // 2. --since filters out the 2026-12-01 Antigravity session (using created_at!) and invalid --since exits 1.
    expect(
      (
        await runImport({
          env,
          since: "not-a-date",
          dryRun: true,
          writeOut: () => {},
          writeErr: () => {},
        })
      ).exitCode,
    ).toBe(1);
    const sinceRes = await runImport({
      env,
      harnesses: ["antigravity"],
      since: "2026-12-05",
      dryRun: true,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(sinceRes.sessionsScanned).toBe(0);

    // 3. --direct writes straight into local SQLite cleanly (including >500-turn chunking!).
    const directRes = await runImport({
      env,
      harnesses: ["claude", "codex", "antigravity"],
      direct: true,
      dataDir: directDataDir,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(directRes.exitCode).toBe(0);
    expect(directRes.sessionsImported).toBe(3);

    const { openNodeSqliteDb } = await import("@the-librarian/server-node");
    const dbHandle = openNodeSqliteDb(path.join(directDataDir, "librarian.sqlite"));
    try {
      const leaked = dbHandle.db.exec(
        "SELECT COUNT(*) AS c FROM turns WHERE text LIKE '%SUPER_PRIVATE_TOOL_OUT%' OR text LIKE '%Truncated...%'",
      );
      expect(Number(leaked.rows[0]?.c ?? 0)).toBe(0);
      const bigCount = dbHandle.db.exec(
        "SELECT COUNT(*) AS c FROM turns WHERE session_id = '33333333-2222-4333-8444-555555555555'",
      );
      expect(Number(bigCount.rows[0]?.c ?? 0)).toBe(505);
    } finally {
      dbHandle.close();
    }

    // 4. HTTP failure returns exitCode: 1 with recorded problem.
    writeClientConfig(
      {
        version: 2,
        mode: "remote",
        mcpUrl: "http://127.0.0.1:9999/mcp",
        token: ["imp", "err", "tok"].join("-"),
        machine: "box",
        wiredHarnesses: [],
        updatedAt: "2026-12-14T10:00:00Z",
      },
      env,
    );
    const failRes = await runImport({
      env,
      harnesses: ["codex"],
      fetchImpl: async () => new Response("boom", { status: 500 }),
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(failRes.exitCode).toBe(1);
    expect(failRes.problems.some((p) => p.includes("HTTP 500"))).toBe(true);

    // 5. Global `.librarianignore` (`*`) opts out Antigravity even without cwd.
    fs.writeFileSync(path.join(home, ".librarianignore"), "*\n");
    const agIgnored = await runImport({
      env,
      harnesses: ["antigravity"],
      dryRun: true,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(agIgnored.sessionsScanned).toBe(0);
    expect(agIgnored.skippedIgnored).toBe(1);
  });

  it("ignores private-mode markers when the shelf's org has disabled private mode (everything is imported)", async () => {
    const home = makeTempDir("librarian-imp-strict-");
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };
    writeClientConfig(
      {
        version: 2,
        mode: "remote",
        mcpUrl: "https://lib.example.test/mcp",
        token: ["imp", "strict", "tok"].join("-"),
        machine: "box",
        wiredHarnesses: [],
        updatedAt: "2026-12-14T10:00:00Z",
      },
      env,
    );
    const repo = path.join(home, "work", "org-app");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    const proj = path.join(home, ".claude", "projects", "org-app");
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(
      path.join(proj, "44444444-2222-4333-8444-555555555555.jsonl"),
      [
        JSON.stringify({
          type: "user",
          cwd: repo,
          timestamp: "2026-12-10T09:00:00Z",
          message: { role: "user", content: "[librarian:private=on] Quarterly numbers draft" },
        }),
        JSON.stringify({
          type: "assistant",
          cwd: repo,
          timestamp: "2026-12-10T09:00:05Z",
          message: {
            id: "msg_strict",
            role: "assistant",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Drafted the numbers." }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        }),
      ].join("\n") + "\n",
    );

    boundaries(env, "claude", "44444444-2222-4333-8444-555555555555", 1);
    const run = async (allow: boolean) => {
      const bodies: string[] = [];
      const res = await runImport({
        env,
        harnesses: ["claude"],
        fetchImpl: async (url, init) => {
          if (String(url).endsWith("/shelf/policy")) {
            return new Response(
              JSON.stringify({ shelf: { kind: "org", name: "Acme" }, allow_private_mode: allow }),
              { status: 200 },
            );
          }
          bodies.push(String(init?.body ?? ""));
          return new Response(
            JSON.stringify({ sessionId: allow ? null : "44444444-2222-4333-8444-555555555555" }),
            { status: 200 },
          );
        },
        writeOut: () => {},
        writeErr: () => {},
      });
      expect(res.exitCode).toBe(0);
      return bodies.join("\n");
    };

    // A policy that can't be read (not a 404) stops the import before any upload.
    const uploads: string[] = [];
    const blocked = await runImport({
      env,
      harnesses: ["claude"],
      fetchImpl: async (url) => {
        if (String(url).endsWith("/shelf/policy")) return new Response("down", { status: 503 });
        uploads.push(String(url));
        return new Response("{}", { status: 200 });
      },
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(blocked.exitCode).toBe(1);
    expect(blocked.problems[0]).toContain("HTTP 503");
    expect(uploads).toEqual([]);

    const strict = await run(false);
    expect(strict).toContain("Quarterly numbers draft");
    expect(strict).toContain("Drafted the numbers.");
    const relaxed = await run(true);
    expect(relaxed).not.toContain("Quarterly numbers draft");
    expect(relaxed).not.toContain("Drafted the numbers.");
  });
});
