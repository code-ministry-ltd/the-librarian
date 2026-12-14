import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";
import { afterEach, describe, expect, it } from "vitest";
import { runImport, writeClientConfig } from "../src/index.js";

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
});
