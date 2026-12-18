import { boundaries } from "./privacy-fixture.js";
import { it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { runImport, writeClientConfig } from "../src/index.js";
import { readAllHarnesses } from "../src/import/readers.js";

for (const harness of ["aeven", "deepseek-harness"] as const) {
  it(
    harness + " requires --include-legacy for copied archives without original timestamps",
    async ({ onTestFinished }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-cordis-"));
      onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
      const env = { HOME: home, AVN_HOME: home, DSH_HOME: home };
      writeClientConfig(
        {
          version: 2,
          mode: "local",
          machine: "desk",
          mcpUrl: "http://localhost/mcp",
          token: "test",
          wiredHarnesses: [harness],
          updatedAt: new Date().toISOString(),
          liveCaptureSince: 1000,
        },
        env,
      );
      fs.mkdirSync(path.join(home, "sessions"));
      fs.writeFileSync(
        path.join(home, "sessions", "copied.jsonl"),
        JSON.stringify({
          seq: 1,
          type: "user/message",
          data: { source: { kind: "user" }, content: [{ type: "text", text: "old conversation" }] },
        }) + "\n",
      );
      const opts = { env, direct: true, dataDir: path.join(home, "data"), harnesses: [harness] };
      expect(await runImport(opts)).toMatchObject({
        exitCode: 0,
        sessionsScanned: 1,
        sessionsImported: 0,
        turnsImported: 0,
      });
      expect(await runImport({ ...opts, includeLegacy: true })).toMatchObject({
        exitCode: 0,
        sessionsImported: 1,
        turnsImported: 1,
      });
    },
  );
  it(
    harness +
      " reads compressed Cordis records, preserving only human prompts, replies and tool outcomes",
    async ({ onTestFinished }) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "cordis-"));
      onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
      const dir = path.join(home, "sessions");
      fs.mkdirSync(dir);
      const env = { HOME: home, AVN_HOME: home, DSH_HOME: home };
      boundaries(env, harness, "test", 1700000000006);
      const file = path.join(dir, "test.jsonl.zstd");
      const usage = {
        inputTokens: 5,
        cacheReadTokens: 40,
        outputTokens: 13,
        reasoningTokens: 10,
        totalTokens: 58,
      };
      const rows =
        [
          { type: "user/message", data: { source: { kind: "plugin" }, content: "hidden" } },
          {
            type: "user/message",
            data: {
              source: { kind: "user" },
              content: [
                { type: "text", text: "prompt" },
                { type: "file", text: "hidden" },
              ],
            },
          },
          {
            type: "assistant/message",
            data: {
              message: {
                model: "example",
                content: [
                  { type: "text", text: "reply" },
                  { type: "tool-call", toolCallId: "t", toolName: "Write", input: "hidden" },
                ],
                usage,
              },
            },
          },
          { type: "tool/call", data: { callId: "t", name: "Write", args: "hidden" } },
          {
            type: "tool/result",
            data: {
              message: {
                content: [
                  { type: "tool-result", toolCallId: "t", isError: true, output: "hidden" },
                ],
              },
            },
          },
          { type: "turn/end", data: { usage } },
          {
            type: "user/message",
            data: { source: { kind: "user" }, content: "[librarian:private=on]" },
          },
          {
            type: "user/message",
            data: { source: { kind: "plugin" }, content: "[librarian:private=off]" },
          },
          { type: "assistant/message", data: { message: { content: "hidden", usage } } },
          { type: "turn/end", data: {} },
        ]
          .map((row, i) => JSON.stringify({ ...row, seq: i, time: 1700000000000 + i }))
          .join("\n") + "\n";
      fs.writeFileSync(file, zlib.zstdCompressSync(rows));
      const [res] = await readAllHarnesses([harness], { home, env });
      const conv = res?.conversations[0];
      expect(conv?.publicTurns).toMatchObject([
        { text: "prompt" },
        { text: "reply" },
        { role: "tool", tool_name: "Write", tool_ok: 0 },
      ]);
      expect(conv?.publicUsage).toMatchObject([
        { input_uncached: 5, cache_read: 40, output: 3, reasoning: 10 },
      ]);
      expect(conv?.privateUsage).toHaveLength(1);
      expect(JSON.stringify(conv)).not.toContain("hidden");
      fs.writeFileSync(file, zlib.zstdCompressSync(rows + "broken\n"));
      const [bad] = await readAllHarnesses([harness], { home, env });
      expect(bad?.conversations).toHaveLength(0);
      expect(bad?.problems).toHaveLength(1);
    },
  );
}

it("a rewind restores the surviving call and keeps earlier turns out of the current usage total", async ({
  onTestFinished,
}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cordis-rewind-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "sessions");
  fs.mkdirSync(dir);
  const records = [
    { type: "assistant/message", data: { usage: { outputTokens: 10 } } },
    { type: "turn/end" },
    { type: "turn/start" },
    { type: "tool/call", data: { callId: "c", name: "Read" } },
    { type: "tool/result", data: { callId: "c", isError: true } },
    { type: "assistant/message", data: { usage: { outputTokens: 20 } } },
    { type: "turn/end" },
    { type: "session/rewind", data: { seq: 4 } },
    { type: "tool/result", data: { callId: "c", isError: false } },
    { type: "turn/end", data: { usage: { outputTokens: 30 } } },
  ];
  fs.writeFileSync(
    path.join(dir, "rewind.jsonl"),
    records.map((row, seq) => JSON.stringify({ ...row, seq })).join("\n") + "\n",
  );
  const [res] = await readAllHarnesses(["aeven"], { home, env: { AVN_HOME: home } });
  const conv = res?.conversations[0];
  expect.soft(conv?.publicUsage.map((u) => u.output)).toEqual([10, 30]);
  expect(conv?.publicTurns).toMatchObject([{ role: "tool", tool_name: "Read", tool_ok: 1 }]);
});
