import { boundaries } from "./privacy-fixture.js";
import { it, expect } from "vitest";
import { utimesSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readAllHarnesses } from "../src/import/readers.js";

it("imports OpenCode 2.5 rows in sequence order without files, reasoning or synthetic messages", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(tmpdir(), "oc-v2-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  boundaries({ HOME: home }, "opencode", "oc", 4000);
  const dir = path.join(home, "opencode");
  mkdirSync(dir);
  const db = new DatabaseSync(path.join(dir, "opencode.db"));
  db.exec(`CREATE TABLE session_v2(id TEXT,parent_id TEXT,directory TEXT);
 CREATE TABLE session_message(id TEXT,session_id TEXT,type TEXT,seq INTEGER,time_created INTEGER,data TEXT);
 CREATE TABLE session_part(message_id TEXT,session_id TEXT,ordinal INTEGER,type TEXT,data TEXT);
 INSERT INTO session_v2 VALUES ('oc',NULL,NULL);
 INSERT INTO session_message VALUES
 ('z','oc','user',1,1000,'{"text":"Check @file","files":[{"data":"hidden"}]}'),
 ('a','oc','assistant',2,2000,'{"model":{"id":"m","providerID":"p"},"tokens":{"input":2,"output":3,"reasoning":1,"cache":{"read":6}},"cost":0.04}'),
 ('s','oc','synthetic',3,3000,'{"text":"hidden"}'),
 ('sc','oc','shell',4,3100,'{"exit":0,"command":"hidden"}'),
 ('se','oc','shell',5,3200,'{"exit":1,"output":"hidden"}'),
 ('sum','oc','assistant',6,3300,'{"summary":true,"model":{"id":"m"},"tokens":{"input":17},"cost":0.07}'),
 ('p','oc','user',7,4000,'{"text":"[librarian:private=on]"}'),
 ('q','oc','assistant',8,5000,'{"model":{"id":"m"},"tokens":{"input":8}}');
 INSERT INTO session_part VALUES
 ('a','oc',3,'tool','{"name":"read","state":{"status":"error","input":{"path":"hidden"},"error":"hidden"}}'),
 ('a','oc',1,'reasoning','{"text":"hidden"}'),
 ('a','oc',2,'text','{"text":"literal code"}'),
 ('sum','oc',1,'text','{"text":"hidden"}'),
 ('q','oc',1,'text','{"text":"hidden"}');`);
  db.close();
  const [result] = await readAllHarnesses(["opencode"], {
    home,
    env: { HOME: home, XDG_DATA_HOME: home },
  });
  expect(result?.problems).toEqual([]);
  const c = result?.conversations[0];
  expect(c?.convId).toBe("oc");
  expect(c?.authoritative).toBe(false);
  const finished = new DatabaseSync(path.join(dir, "opencode.db"));
  finished.exec("INSERT INTO session_message VALUES ('i','oc','idle',9,6000,'{}')");
  finished.close();
  const [settled] = await readAllHarnesses(["opencode"], {
    home,
    env: { HOME: home, XDG_DATA_HOME: home },
  });
  expect(settled?.conversations[0]?.authoritative).toBe(true);
  expect(c?.publicTurns).toMatchObject([
    { text: "Check @file" },
    { text: "literal code" },
    { tool_ok: 0, tool_name: "read" },
    { tool_name: "shell", tool_ok: 1 },
    { tool_name: "shell", tool_ok: 0 },
    { role: "compaction" },
  ]);
  expect(c?.publicUsage).toMatchObject([
    {
      id: "oc:a",
      model: "p/m",
      input_uncached: 2,
      cache_read: 6,
      output: 3,
      reasoning: 1,
      cost_usd: 0.04,
    },
    { id: "oc:sum", input_uncached: 17, cost_usd: 0.07 },
  ]);
  expect(c?.privateUsage).toMatchObject([{ is_private: true, input_uncached: 8 }]);
  expect(JSON.stringify(c)).not.toContain("hidden");
});

it("uses Pi message timestamps for usage identity and preserves compaction boundaries without generated prose", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(tmpdir(), "pi-log-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".pi/agent/sessions");
  mkdirSync(dir, { recursive: true });
  const records = [
    { type: "session", id: "pi-demo" },
    {
      type: "message",
      message: {
        role: "assistant",
        model: "m",
        timestamp: 1234,
        content: [
          { type: "thinking", thinking: "hidden" },
          { type: "text", text: "reply" },
        ],
        usage: { output: 12, reasoning: 5, totalTokens: 12 },
      },
    },
    { type: "compaction", summary: "hidden" },
  ];
  writeFileSync(
    path.join(dir, "test.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  const [result] = await readAllHarnesses(["pi"], { home, env: { HOME: home } });
  const c = result?.conversations[0];
  expect(c?.publicUsage).toMatchObject([{ id: "pi-demo:1234", output: 7, reasoning: 5 }]);
  expect(c?.publicTurns).toMatchObject([{ text: "reply" }, { role: "compaction" }]);
  expect(JSON.stringify(c)).not.toContain("hidden");
});
it("requires both a settled file and resolved Pi calls before replacement", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(tmpdir(), "pi-pending-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".pi/agent/sessions");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "conversation.jsonl");
  const records: unknown[] = [
    { type: "session", id: "pi" },
    { type: "message", message: { role: "user", content: "review" } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "a", name: "read" },
          { type: "toolCall", id: "b", name: "edit" },
        ],
      },
    },
  ];
  const check = async (settled: boolean) => {
    writeFileSync(file, records.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (settled) utimesSync(file, 10, 10);
    const [result] = await readAllHarnesses(["pi"], { home, env: { HOME: home } });
    return result?.conversations[0]?.authoritative;
  };
  records.push({
    type: "message",
    message: { role: "toolResult", toolCallId: "a", isError: true },
  });
  expect(await check(true)).toBe(false);
  records.push({
    type: "message",
    message: { role: "toolResult", toolCallId: "b", isError: false },
  });
  expect(await check(false)).toBe(false);
  expect(await check(true)).toBe(true);
});
