// Antigravity auto-capture adapter — unit tests covering transcript parsing,
// forward-only private-span skipping, byte-offset cursor persistence, bounded
// backlog draining, LIBRARIAN_AUTO_SAVE kill-switch, and fail-soft behaviour.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupTempDir, makeTempDir } from "./helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = path.join(REPO_ROOT, "integrations", "antigravity", "scripts", "lib");

const transcript = await import(path.join(LIB, "transcript.mjs"));
const cursor = await import(path.join(LIB, "cursor.mjs"));
const post = await import(path.join(LIB, "post.mjs"));
const capture = await import(path.join(LIB, "capture.mjs"));

const TEST_TOKEN = ["agy", "unit", "tok"].join("-");
const BASE_ENV = {
  LIBRARIAN_MCP_URL: "https://lib.example/mcp",
  LIBRARIAN_AGENT_TOKEN: TEST_TOKEN,
};

function userLine(text: string, opts: { wrapped?: boolean; ts?: string } = {}): string {
  const wrapped = opts.wrapped ?? true;
  const content = wrapped
    ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-28T20:00:00Z.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>`
    : text;
  return `${JSON.stringify({
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: opts.ts ?? "2026-11-28T20:00:00Z",
    content,
  })}\n`;
}

function assistantLine(
  text: string | undefined,
  opts: { thinking?: string; toolCalls?: unknown[]; ts?: string } = {},
): string {
  const entry: Record<string, unknown> = {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: opts.ts ?? "2026-11-28T20:00:05Z",
  };
  if (text !== undefined) entry.content = text;
  if (opts.thinking !== undefined) entry.thinking = opts.thinking;
  if (opts.toolCalls !== undefined) entry.tool_calls = opts.toolCalls;
  return `${JSON.stringify(entry)}\n`;
}

function genericLine(text: string): string {
  return `${JSON.stringify({
    step_index: 2,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-11-28T20:00:02Z",
    content: text,
  })}\n`;
}

function systemLine(text: string): string {
  return `${JSON.stringify({
    step_index: 3,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: "2026-11-28T20:00:03Z",
    content: text,
  })}\n`;
}

describe("antigravity transcript parser", () => {
  it("unwraps <USER_REQUEST> prose, keeps PLANNER_RESPONSE content, and drops metadata/thinking/tools/GENERIC/SYSTEM", () => {
    const raw = [
      userLine("We chose PostgreSQL for multi-tenant isolation."),
      assistantLine(undefined, {
        thinking: "Internal chain-of-thought that must not leak",
        toolCalls: [{ name: "read_file", args: { Path: "/repo/package.json" } }],
      }),
      genericLine("file contents of package.json"),
      systemLine("Reminder: work efficiently."),
      assistantLine("Recorded — PostgreSQL is used for multi-tenant isolation.", {
        thinking: "More private reasoning",
      }),
      userLine("Plain unwrapped user follow-up.", { wrapped: false }),
    ].join("");

    const turns = transcript.entriesToTurns(transcript.parseEntries(raw));
    expect(turns).toEqual([
      {
        role: "user",
        text: "We chose PostgreSQL for multi-tenant isolation.",
        ts: "2026-11-28T20:00:00Z",
      },
      {
        role: "assistant",
        text: "Recorded — PostgreSQL is used for multi-tenant isolation.",
        ts: "2026-11-28T20:00:05Z",
      },
      {
        role: "user",
        text: "Plain unwrapped user follow-up.",
        ts: "2026-11-28T20:00:00Z",
      },
    ]);
  });

  it("preserves quoted metadata tags inside <USER_REQUEST>, drops unknown trailing tags, and skips non-DONE statuses", () => {
    const raw = [
      `${JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-28T20:00:00Z",
        content:
          "<USER_REQUEST>\nQuoted <ADDITIONAL_METADATA>inside prose</ADDITIONAL_METADATA> stays.\n</USER_REQUEST>\n<UNKNOWN_CONTEXT_TAG>\nshould not leak\n</UNKNOWN_CONTEXT_TAG>",
      })}\n`,
      `${JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        created_at: "2026-11-28T20:00:01Z",
        content: "Canceled partial reply",
      })}\n`,
      `${JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: "2026-11-28T20:00:02Z",
        content: "Errored reply",
      })}\n`,
    ].join("");

    expect(transcript.entriesToTurns(transcript.parseEntries(raw))).toEqual([
      {
        role: "user",
        text: "Quoted <ADDITIONAL_METADATA>inside prose</ADDITIONAL_METADATA> stays.",
        ts: "2026-11-28T20:00:00Z",
      },
    ]);
  });

  it("fails closed when truncated_fields includes content so an elided private toggle never leaks", () => {
    const raw = [
      userLine("Public turn before"),
      `${JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-28T20:01:00Z",
        content: "<USER_REQUEST>\nhead\n<truncated 500 bytes>\ntail\n</USER_REQUEST>",
        truncated_fields: ["content"],
      })}\n`,
      userLine("Subsequent turn after truncated message"),
      assistantLine("[librarian:private=off]"),
      userLine("Public after explicit off"),
    ].join("");

    const turns = transcript.entriesToTurns(transcript.parseEntries(raw));
    const filtered = transcript.filterPrivateSpans(turns, { startPrivate: false });
    expect(filtered.kept).toEqual([
      { role: "user", text: "Public turn before", ts: "2026-11-28T20:00:00Z" },
      { role: "user", text: "Public after explicit off", ts: "2026-11-28T20:00:00Z" },
    ]);
    expect(filtered.endPrivate).toBe(false);
  });

  it("handles mid-sentence private markers and both markers in one turn (last marker wins)", () => {
    const res = transcript.filterPrivateSpans(
      [
        { role: "user", text: "Discussing [librarian:private=on] pauses capture" },
        { role: "user", text: "Must be skipped" },
        {
          role: "user",
          text: "Turn off [librarian:private=off] then back on [librarian:private=on]",
        },
        { role: "user", text: "Still skipped because last marker was on" },
        { role: "user", text: "Turn on [librarian:private=on] then off [librarian:private=off]" },
        { role: "user", text: "Shipped again" },
      ],
      { startPrivate: false },
    );
    expect(res.kept).toEqual([{ role: "user", text: "Shipped again" }]);
    expect(res.endPrivate).toBe(false);
  });

  it("handles malformed trailing lines and multibyte UTF-8 line boundaries cleanly", () => {
    const line1 = userLine("Emoji test 🚀 café");
    const partial = '{"source":"USER_EXPLICIT","type":"USER_INPUT","content":"half-written';
    const buf = Buffer.from(line1 + partial, "utf8");

    const consumed = transcript.completeLineBytes(buf);
    expect(consumed).toBe(Buffer.byteLength(line1, "utf8"));
    const entries = transcript.parseEntries(buf.subarray(0, consumed).toString("utf8"));
    expect(transcript.entriesToTurns(entries)).toHaveLength(1);
  });

  it("skips private spans and marker turns forward-only across runs", () => {
    const firstBatch = [
      { role: "user", text: "Public before" },
      { role: "assistant", text: "Private mode is ON. [librarian:private=on]" },
      { role: "user", text: "Secret salary numbers" },
    ];
    const r1 = transcript.filterPrivateSpans(firstBatch, { startPrivate: false });
    expect(r1.kept).toEqual([{ role: "user", text: "Public before" }]);
    expect(r1.endPrivate).toBe(true);

    const secondBatch = [
      { role: "user", text: "Still secret across run boundary" },
      { role: "assistant", text: "Private mode is OFF. [librarian:private=off]" },
      { role: "user", text: "Public after" },
    ];
    const r2 = transcript.filterPrivateSpans(secondBatch, { startPrivate: r1.endPrivate });
    expect(r2.kept).toEqual([{ role: "user", text: "Public after" }]);
    expect(r2.endPrivate).toBe(false);
  });

  it('stamps harness:"antigravity" and omits ended unless true', () => {
    const p1 = transcript.buildPayload({
      conversationId: "conv-123",
      seq: 1,
      turns: [{ role: "user", text: "hello" }],
    });
    expect(p1).toEqual({
      conv_id: "conv-123",
      harness: "antigravity",
      seq: 1,
      turns: [{ role: "user", text: "hello" }],
    });

    const p2 = transcript.buildPayload({
      conversationId: "conv-123",
      seq: 2,
      turns: [],
      ended: true,
      project: "the-librarian",
    });
    expect(p2).toEqual({
      conv_id: "conv-123",
      harness: "antigravity",
      seq: 2,
      turns: [],
      ended: true,
      project: "the-librarian",
    });
  });
});

describe("antigravity post URL derivation and header auth", () => {
  it("rewrites LIBRARIAN_MCP_URL to same-origin /transcript and rejects non-http schemes", () => {
    expect(post.deriveTranscriptUrl("https://lib.example:8443/mcp?foo=1")).toBe(
      "https://lib.example:8443/transcript",
    );
    expect(post.deriveTranscriptUrl("file:///etc/passwd")).toBeNull();
    expect(post.deriveTranscriptUrl(undefined)).toBeNull();
  });

  it("postDelta sends Bearer auth header only, enforces redirect:error, and returns ok:false on non-2xx", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ buffered: 0 }), { status: 401 });
    }) as typeof globalThis.fetch;
    try {
      const ack = await post.postDelta("https://lib.example/transcript", { turns: [] }, TEST_TOKEN);
      expect(ack).toEqual({ ok: false, status: 401, buffered: 0 });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.init.redirect).toBe("error");
      expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe(
        `Bearer ${TEST_TOKEN}`,
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("antigravity cursor safety and isolation", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = makeTempDir();
  });
  afterEach(() => {
    if (tmp) cleanupTempDir(tmp);
    tmp = "";
  });

  it("prevents path traversal, isolates concurrent conversations, and preserves active >7-day cursors", () => {
    const p = cursor.cursorPath(tmp, "../../etc/passwd");
    expect(p.startsWith(cursor.cursorsDir(tmp))).toBe(true);
    expect(path.basename(p)).not.toContain("..");

    cursor.writeCursor(tmp, "conv-a", { offset: 100, seq: 1, private: false });
    cursor.writeCursor(tmp, "conv-b", { offset: 200, seq: 2, private: true });
    expect(cursor.readCursor(tmp, "conv-a")).toEqual({ offset: 100, seq: 1, private: false });
    expect(cursor.readCursor(tmp, "conv-b")).toEqual({ offset: 200, seq: 2, private: true });

    // Backdate both cursors >8 days; pruning while excluding conv-b keeps conv-b intact.
    const oldTime = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(cursor.cursorPath(tmp, "conv-a"), oldTime, oldTime);
    fs.utimesSync(cursor.cursorPath(tmp, "conv-b"), oldTime, oldTime);
    cursor.pruneOldCursors(tmp, 7 * 24 * 60 * 60 * 1000, "conv-b");
    expect(fs.existsSync(cursor.cursorPath(tmp, "conv-a"))).toBe(false);
    expect(cursor.readCursor(tmp, "conv-b")).toEqual({ offset: 200, seq: 2, private: true });
  });

  it("resets corrupt cursor with offset>0 and non-boolean private instead of failing open", () => {
    fs.mkdirSync(cursor.cursorsDir(tmp), { recursive: true });
    fs.writeFileSync(
      cursor.cursorPath(tmp, "conv-corrupt"),
      JSON.stringify({ offset: 50, seq: 1 }),
    );
    expect(cursor.readCursor(tmp, "conv-corrupt")).toEqual({ offset: 0, seq: 0, private: false });
  });
});

describe("antigravity capture orchestrator", () => {
  let tmp = "";
  beforeEach(() => {
    tmp = makeTempDir();
  });
  afterEach(() => {
    if (tmp) cleanupTempDir(tmp);
    tmp = "";
  });

  it("ships prose turns, advances cursor on 2xx ack, and never ships private turns retroactively", async () => {
    const dataDir = path.join(tmp, "plugin-data");
    const transcriptFile = path.join(tmp, "transcript.jsonl");
    const posted: unknown[] = [];
    const fakePost = async (_url: string, payload: unknown, token: string) => {
      expect(token).toBe(TEST_TOKEN);
      posted.push(payload);
      return { ok: true, status: 202, buffered: 1 };
    };

    fs.writeFileSync(
      transcriptFile,
      userLine("Public fact 1") +
        assistantLine("Got it.") +
        assistantLine("[librarian:private=on]") +
        userLine("Top secret"),
      "utf8",
    );

    const env = { ...BASE_ENV, PLUGIN_DATA: dataDir };
    const r1 = await capture.runCapture(
      {
        conversationId: "conv-abc",
        transcriptPath: transcriptFile,
        cwd: tmp,
        hookEventName: "Stop",
      },
      env,
      { post: fakePost },
    );
    expect(r1.posted).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      conv_id: "conv-abc",
      harness: "antigravity",
      seq: 1,
      turns: [
        { role: "user", text: "Public fact 1" },
        { role: "assistant", text: "Got it." },
      ],
    });
    expect(cursor.readCursor(dataDir, "conv-abc").private).toBe(true);

    // Toggle back off and add a new public turn — "Top secret" must never ship.
    fs.appendFileSync(
      transcriptFile,
      assistantLine("[librarian:private=off]") + userLine("Public fact 2"),
      "utf8",
    );
    const r2 = await capture.runCapture(
      {
        conversationId: "conv-abc",
        transcriptPath: transcriptFile,
        cwd: tmp,
        hookEventName: "Stop",
      },
      env,
      { post: fakePost },
    );
    expect(r2.posted).toBe(true);
    expect(posted).toHaveLength(2);
    expect(JSON.stringify(posted)).not.toContain("Top secret");
    expect(posted[1]).toMatchObject({
      seq: 2,
      turns: [{ role: "user", text: "Public fact 2" }],
    });
  });

  it("holds cursor on transient POST failure and drains a >256 KiB backlog in bounded chunks", async () => {
    const dataDir = path.join(tmp, "plugin-data");
    const transcriptFile = path.join(tmp, "transcript.jsonl");
    const bigText = "x".repeat(40 * 1024);
    let content = "";
    for (let i = 0; i < 8; i++) {
      content += userLine(`chunk-${i} ${bigText}`);
    }
    fs.writeFileSync(transcriptFile, content, "utf8");

    const env = { ...BASE_ENV, PLUGIN_DATA: dataDir };
    const hook = { conversationId: "conv-big", transcriptPath: transcriptFile, cwd: tmp };

    // First attempt fails — cursor must remain at 0.
    const failed = await capture.runCapture(hook, env, {
      post: async () => ({ ok: false, status: 503 }),
    });
    expect(failed.posted).toBe(false);
    expect(failed.skipped).toBe("not-acked");
    expect(cursor.readCursor(dataDir, "conv-big").offset).toBe(0);

    // Next two attempts succeed and drain all 8 lines across two bounded windows.
    const shippedChunks: Array<{ turns: unknown[] }> = [];
    const okPost = async (_url: string, payload: { turns: unknown[] }) => {
      shippedChunks.push(payload);
      return { ok: true, status: 202 };
    };
    const r1 = await capture.runCapture(hook, env, { post: okPost });
    const r2 = await capture.runCapture(hook, env, { post: okPost });
    const r3 = await capture.runCapture(hook, env, { post: okPost });
    expect(r1.posted).toBe(true);
    expect(r2.posted).toBe(true);
    expect(r3.posted).toBe(false);
    expect(r3.skipped).toBe("no-new-turns");
    expect(shippedChunks.reduce((n, c) => n + c.turns.length, 0)).toBe(8);
  });

  it("honors LIBRARIAN_AUTO_SAVE=false and fails soft when unconfigured or missing fields", async () => {
    const dataDir = path.join(tmp, "plugin-data");
    const transcriptFile = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(transcriptFile, userLine("Should not ship"), "utf8");

    let called = false;
    const spyPost = async () => {
      called = true;
      return { ok: true, status: 202 };
    };

    const disabled = await capture.runCapture(
      { conversationId: "conv-off", transcriptPath: transcriptFile, cwd: tmp },
      { ...BASE_ENV, PLUGIN_DATA: dataDir, LIBRARIAN_AUTO_SAVE: "false" },
      { post: spyPost },
    );
    expect(disabled).toEqual({ posted: false, skipped: "disabled" });
    expect(called).toBe(false);

    const noSession = await capture.runCapture(
      { transcriptPath: transcriptFile, cwd: tmp },
      { ...BASE_ENV, PLUGIN_DATA: dataDir },
      { post: spyPost },
    );
    expect(noSession).toEqual({ posted: false, skipped: "no-session" });

    const noConfig = await capture.runCapture(
      { conversationId: "conv-nc", transcriptPath: transcriptFile, cwd: tmp },
      { PLUGIN_DATA: dataDir },
      { post: spyPost },
    );
    expect(noConfig).toEqual({ posted: false, skipped: "not-configured" });
    expect(called).toBe(false);
  });

  it("prefers sibling transcript_full.jsonl, holds cursor on oversized or corrupt lines, and never logs secrets/prose", async () => {
    const dataDir = path.join(tmp, "plugin-data");
    const env = { ...BASE_ENV, PLUGIN_DATA: dataDir };
    const compactPath = path.join(tmp, "transcript.jsonl");
    const fullPath = path.join(tmp, "transcript_full.jsonl");

    // Compact file has truncated content; full sibling has the real private toggle.
    fs.writeFileSync(
      compactPath,
      `${JSON.stringify({
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\nhead <truncated 100 bytes> tail\n</USER_REQUEST>",
        truncated_fields: ["content"],
      })}\n` + userLine("Secret after toggle"),
      "utf8",
    );
    fs.writeFileSync(
      fullPath,
      userLine("Full message containing [librarian:private=on] marker") +
        userLine("Secret after toggle"),
      "utf8",
    );

    const posted: unknown[] = [];
    const res = await capture.runCapture(
      { conversationId: "conv-full", transcriptPath: compactPath, cwd: tmp },
      env,
      {
        post: async (_url: string, payload: unknown) => {
          posted.push(payload);
          return { ok: true, status: 202 };
        },
      },
    );
    expect(res).toEqual({ posted: false, skipped: "no-new-turns" });
    expect(posted).toHaveLength(0);
    expect(cursor.readCursor(dataDir, "conv-full").private).toBe(true);

    // Oversized single line (>256 KiB) holds cursor instead of skipping mid-line.
    const oversizedPath = path.join(tmp, "oversized.jsonl");
    fs.writeFileSync(oversizedPath, userLine("x".repeat(270 * 1024)), "utf8");
    const overRes = await capture.runCapture(
      { conversationId: "conv-over", transcriptPath: oversizedPath, cwd: tmp },
      env,
      { post: async () => ({ ok: true, status: 202 }) },
    );
    expect(overRes).toEqual({ posted: false, skipped: "oversized-record" });
    expect(cursor.readCursor(dataDir, "conv-over").offset).toBe(0);

    // Corrupt complete line holds cursor instead of skipping past a possible private toggle.
    const corruptPath = path.join(tmp, "corrupt.jsonl");
    fs.writeFileSync(corruptPath, "{not valid json}\n" + userLine("Sensitive prose"), "utf8");
    const corruptRes = await capture.runCapture(
      { conversationId: "conv-corrupt-line", transcriptPath: corruptPath, cwd: tmp },
      env,
      { post: async () => ({ ok: true, status: 202 }) },
    );
    expect(corruptRes).toEqual({ posted: false, skipped: "invalid-transcript-line" });
    expect(cursor.readCursor(dataDir, "conv-corrupt-line").offset).toBe(0);

    // Sidecar log must never leak the token or user prose.
    const sidecar = fs.readFileSync(path.join(dataDir, "capture.log"), "utf8");
    expect(sidecar).not.toContain(TEST_TOKEN);
    expect(sidecar).not.toContain("Sensitive prose");
  });

  it("drains >256 KiB of GENERIC tool noise in a single Stop to reach the final assistant reply", async () => {
    const dataDir = path.join(tmp, "plugin-data");
    const transcriptFile = path.join(tmp, "tool-burst.jsonl");
    const noise = genericLine("y".repeat(40 * 1024)).repeat(8); // ~320 KiB of GENERIC
    fs.writeFileSync(transcriptFile, noise + assistantLine("Final answer after burst"), "utf8");

    const posted: Array<{ turns: unknown[] }> = [];
    const res = await capture.runCapture(
      { conversationId: "conv-burst", transcriptPath: transcriptFile, cwd: tmp },
      { ...BASE_ENV, PLUGIN_DATA: dataDir },
      {
        post: async (_url: string, payload: { turns: unknown[] }) => {
          posted.push(payload);
          return { ok: true, status: 202 };
        },
      },
    );
    expect(res.posted).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]?.turns).toEqual([
      { role: "assistant", text: "Final answer after burst", ts: "2026-11-28T20:00:05Z" },
    ]);
  });
});
