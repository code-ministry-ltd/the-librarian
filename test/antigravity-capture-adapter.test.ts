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
});
