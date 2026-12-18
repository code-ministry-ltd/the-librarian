import { boundaries } from "./privacy-fixture.mjs";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  readFileSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import { it, expect } from "vitest";
import { runCapture, cursorPath } from "../codex/scripts/lib/capture.mjs";
import { readAllHarnesses } from "../../packages/cli/src/import/readers.ts";

const event = (payload) => ({ type: "event_msg", payload });
const prompt = (text) =>
  event({
    type: "item_completed",
    item: {
      type: "UserMessage",
      content: [
        { type: "text", text },
        { type: "file", text: "csv-body" },
      ],
    },
  });
const reply = (text) => ({
  type: "response_item",
  payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
});
const usage = event({
  type: "token_count",
  info: {
    last_usage_includes_reasoning: true,
    last_token_usage: {
      input_tokens: 12,
      cached_input_tokens: 5,
      output_tokens: 9,
      reasoning_output_tokens: 6,
    },
  },
});
it("Codex live and import agree across mirrors, partial privacy markers and large media", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "rollout-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".codex", "sessions");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "rollout-test.jsonl");
  const id = "01234567-1234-1234-1234-123456789abc";
  const env = { HOME: home, CODEX_PLUGIN_DATA: home };
  const sent = [];
  const hook = () =>
    runCapture({ session_id: id, transcript_path: file, cwd: home }, env, {
      settings: { autoSave: true, mcpUrl: "http://localhost/mcp", token: "test", machine: "desk" },
      post: async (_, payload) => {
        sent.push(payload);
        return { ok: true };
      },
    });
  const append = (...rows) =>
    appendFileSync(
      file,
      rows.map((row) => JSON.stringify({ timestamp: "2026-12-10T11:00:00Z", ...row })).join("\n") +
        "\n",
    );
  writeFileSync(file, "");
  append({ type: "session_meta", payload: { id, cwd: home } }, prompt("Hello"));
  await hook();
  expect(sent[0]?.turns[0].text).toBe("Hello");
  append(
    event({ type: "user_message", message: "Hello" }),
    prompt("Hello"),
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "injected" },
          { type: "input_image", image_url: "x".repeat(2 ** 21) },
        ],
      },
    },
    reply("Hi"),
    usage,
    {
      type: "response_item",
      payload: { type: "custom_tool_call", name: "apply_patch", call_id: "1", input: "patch-body" },
    },
  );
  boundaries(env, "codex", id, Date.UTC(2026, 11, 10, 11, 1), Date.UTC(2026, 11, 10, 11, 2));
  const marker = JSON.stringify({
    ...prompt("[librarian:private=on]"),
    timestamp: "2026-12-10T11:01:00Z",
  });
  const split = marker.indexOf("private");
  appendFileSync(file, marker.slice(0, split));
  await hook();
  expect(readFileSync(cursorPath(home, id), "utf8")).not.toContain("patch-body");
  appendFileSync(file, marker.slice(split) + "\n");
  append(
    { ...reply("hidden"), timestamp: "2026-12-10T11:01:00Z" },
    { ...usage, timestamp: "2026-12-10T11:01:01Z" },
    { ...prompt("[librarian:private=off]"), timestamp: "2026-12-10T11:02:00Z" },
    { ...reply("public"), timestamp: "2026-12-10T11:03:00Z" },
    event({ type: "task_complete" }),
  );
  await hook();
  const history = async () =>
    (await readAllHarnesses(["codex"], { home, machine: "desk", env }))[0];
  const [conv] = (await history()).conversations;
  expect(conv.authoritative).toBe(true);
  expect(conv.publicTurns.map((t) => t.text)).toEqual(["Hello", "Hello", "Hi", "public"]);
  expect(sent.flatMap((p) => p.turns)).toEqual(conv.publicTurns);
  expect(conv.publicUsage[0]).toMatchObject({
    input_uncached: 7,
    cache_read: 5,
    output: 3,
    reasoning: 6,
  });
  expect(sent.flatMap((p) => p.usage ?? [])).toEqual([...conv.publicUsage, ...conv.privateUsage]);
  expect(conv.privateUsage).toHaveLength(1);
  appendFileSync(file, '{"bad":');
  expect((await history()).conversations).toHaveLength(0);
  appendFileSync(file, "\n");
  append(reply("after gap"));
  await hook();
  expect(JSON.stringify(sent)).not.toContain("after gap");
  expect((await history()).conversations).toHaveLength(0);
});

it("keeps a beta.1 cursor without privacy history anonymous on resume", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "upgrade-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "session.jsonl");
  const id = "upgrade";
  const prefix = JSON.stringify(prompt("[librarian:private=on]")) + "\n";
  writeFileSync(
    file,
    prefix + JSON.stringify(reply("hidden")) + "\n" + JSON.stringify(usage) + "\n",
  );
  const cursor = cursorPath(home, id);
  mkdirSync(path.dirname(cursor), { recursive: true });
  writeFileSync(
    cursor,
    JSON.stringify({ offset: Buffer.byteLength(prefix), private: false, seq: 1, turnSeq: 1 }),
  );
  const sent = [];
  await runCapture(
    { session_id: id, transcript_path: file, cwd: home },
    { HOME: home, CODEX_PLUGIN_DATA: home },
    {
      settings: { autoSave: true, mcpUrl: "http://localhost/mcp", token: "test", machine: "desk" },
      post: async (_, payload) => {
        sent.push(payload);
        return { ok: true };
      },
    },
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ is_private: true, turns: [], usage: [{ reasoning: 6 }] });
  expect(JSON.stringify(sent)).not.toMatch(/hidden|upgrade/);
});
