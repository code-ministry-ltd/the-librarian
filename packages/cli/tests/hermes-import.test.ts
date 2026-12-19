import { boundaries } from "./privacy-fixture.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { it, expect } from "vitest";
import { readAllHarnesses } from "../src/import/readers.js";

it("imports the Hermes v1 exchange with active tool pairs and a single session total", async ({
  onTestFinished,
}) => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../integrations/hermes/tests/exchange-v1.json"),
      "utf8",
    ),
  ) as { messages: Record<string, unknown>[]; expected: string[] };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-"));
  onTestFinished(() => fs.rmSync(home, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.exec(`CREATE TABLE sessions(id,model,input_tokens,output_tokens,actual_cost_usd,estimated_cost_usd,ended_at);
 INSERT INTO sessions VALUES('a','example',10,20,0.2,0.9,1780010010);
 CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,tool_calls,tool_call_id,timestamp DEFAULT 1780010000,active DEFAULT 1,compacted DEFAULT 0,_compressed_summary DEFAULT 0);`);
  for (const m of fixture.messages)
    db.prepare(
      "INSERT INTO messages(session_id,role,content,tool_calls,tool_call_id) VALUES('a',?,?,?,?)",
    ).run(
      String(m.role),
      typeof m.content === "string" ? m.content : (JSON.stringify(m.content) ?? null),
      JSON.stringify(m.tool_calls ?? []),
      String(m.tool_call_id ?? ""),
    );
  db.exec("INSERT INTO messages(session_id,role,content,active) VALUES('a','user','rewound',0)");
  const readResult = async (allowPrivateMode = true) =>
    (
      await readAllHarnesses(["hermes"], {
        home,
        allowPrivateMode,
        machine: "desk",
        env: { HOME: home, HERMES_HOME: home },
      })
    )[0];
  const read = async () => (await readResult())?.conversations[0];
  const session = await read();
  expect(session?.publicTurns.map((t) => t.text)).toEqual(fixture.expected);
  expect(session?.publicUsage).toMatchObject([{ cost_usd: 0.2, input_uncached: 10, output: 20 }]);
  db.exec(
    "INSERT INTO messages(session_id,role,content) VALUES('a','user','[librarian:private=on]'),('a','assistant','Example [librarian:private=off]'),('a','user','hidden')",
  );

  boundaries({ HOME: home }, "hermes", "a", 1780010001500, 1780010002000);
  db.exec("UPDATE messages SET timestamp=1780010001 WHERE id>(select max(id)-3 from messages)");
  db.exec(`INSERT INTO messages(session_id,role,content,tool_calls,timestamp)
   VALUES('a','assistant','', '[{"id":"later","function":{"name":"private_lookup"}}]',1780010001);
   INSERT INTO messages(session_id,role,content,tool_call_id,timestamp)
   VALUES('a','tool','{"exit_code":0}','later',1780010003);`);
  const mixed = await read();
  expect(mixed?.publicTurns.map((t) => t.text)).toEqual(fixture.expected);
  expect(mixed?.publicUsage).toEqual([]);
  db.exec(`DELETE FROM messages;
    INSERT INTO messages(session_id,role,content,active,compacted,_compressed_summary) VALUES
      ('a','user','retained',0,1,0),
      ('a','assistant','hidden summary',1,0,1),
      ('a','user','Private mode is OFF. [librarian:private=off] — normal automatic transcript capture resumed forward-only.',1,0,0),
      ('a','assistant','hidden same exchange',1,0,0),
      ('a','user','visible',1,0,0);`);
  db.exec("UPDATE messages SET timestamp=1780010001 WHERE id IN(3,4)");
  const offOnly = await read();
  expect(offOnly?.publicTurns.map((t) => [t.role, t.text])).toEqual([
    ["user", "retained"],
    ["compaction", "Context compacted"],
    ["user", "visible"],
  ]);
  expect(offOnly?.publicUsage).toEqual([]);
  expect(offOnly?.privateUsage).toMatchObject([
    { is_private: true, input_uncached: 10, output: 20 },
  ]);
  db.exec("UPDATE messages SET timestamp=1780010001");
  const entirelyPrivate = await read();
  expect(entirelyPrivate?.publicTurns).toEqual([]);
  expect(entirelyPrivate?.privateUsage).toMatchObject([
    { is_private: true, id: expect.stringMatching(/^priv:/) },
  ]);
  db.exec("UPDATE messages SET timestamp=1780010000 WHERE id NOT IN (3,4)");
  db.exec(`INSERT INTO messages(session_id,role,content,active) VALUES
      ('a','user','[librarian:private=on]',0),
      ('a','user','hidden',1),
      ('a','assistant','hidden',1),
      ('a','user','Private mode is OFF. [librarian:private=off] — normal automatic transcript capture resumed forward-only.',1),
      ('a','assistant','hidden same exchange',1),
      ('a','user','resumed',1);`);
  db.exec("UPDATE messages SET timestamp=1780010001 WHERE id BETWEEN 6 AND 10");
  expect((await read())?.publicTurns.map((t) => t.text)).toEqual([
    "retained",
    "Context compacted",
    "visible",
    "resumed",
  ]);

  // The profile ledger takes precedence over the older shared record.
  const privacy = path.join(home, "librarian", "privacy");
  fs.mkdirSync(privacy, { recursive: true });
  const ledger = path.join(privacy, createHash("sha256").update("a").digest("hex") + ".json");
  fs.writeFileSync(ledger, "[1780010000000]");
  const profileImport = (await readResult(false))?.conversations[0];
  expect(profileImport?.publicTurns).toEqual([]);
  expect(profileImport?.publicUsage).toEqual([]);
  expect(profileImport?.privateUsage).toMatchObject([{ is_private: true }]);

  fs.writeFileSync(ledger, "[]");
  const invalid = await readResult();
  expect(invalid?.conversations).toEqual([]);
  expect(invalid?.problems).toEqual(["Invalid Hermes session. Skipped incomplete snapshot."]);

  // Legacy transcript markers still protect private prose without a ledger.
  db.exec(`INSERT INTO sessions VALUES('markers','example',10,20,0.2,0.9,1780010010);
    INSERT INTO messages(session_id,role,content) VALUES
      ('markers','user','[librarian:private=on]'),
      ('markers','assistant','private legacy text'),
      ('markers','user','[librarian:private=off]'),
      ('markers','user','public legacy text');`);
  db.close();
  const markerImport = (await readResult(false))?.conversations.find(
    (conv) => conv.convId === "hermes:desk:markers",
  );
  expect(markerImport?.publicTurns.map((turn) => turn.text)).toEqual(["public legacy text"]);
  expect(markerImport?.publicUsage).toEqual([]);
  expect(markerImport?.privateUsage).toMatchObject([{ is_private: true }]);
});
