import { strToU8, zipSync } from "fflate";
import { expect } from "vitest";
import { migrate } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import { createLibrarianApp } from "../src/http-app.js";
import type { ListSessionsResult } from "../src/retrieval.js";

export async function runV1VaultImportContract(db: SqlDb): Promise<void> {
  migrate(db);

  const app = createLibrarianApp({
    db,
    authenticate(request) {
      const role = request.headers.get("x-test-role");
      if (role === "unassigned") return { authenticated: true };
      if (role === "owner" || role === "admin" || role === "member") {
        return { authenticated: true, memberId: role, role };
      }
      return null;
    },
  });
  const startedAt = "2025-02-13T10:00:00.000Z";
  const secret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
  const deployNote = [
    "---",
    'title: "Deploy preference"',
    `created_at: "${startedAt}"`,
    "tags: [ops, deploy]",
    "---",
    "",
    "# Deployment",
    "Stage canary releases before promoting them.",
    `Retired credential: ${secret}`,
    "",
  ].join("\n");
  const databaseNote = "# Database\n\nSchedule routine vacuum runs.\n";
  const archive = zipSync({
    "infrastructure/deploy.md": strToU8(deployNote),
    "infrastructure/database.md": strToU8(databaseNote),
  }).slice().buffer;
  const upload = (role: string, body: BodyInit = archive) =>
    app.request("/api/import/v1", {
      method: "POST",
      headers: { "x-test-role": role, "content-type": "application/zip" },
      body,
    });
  const ownerHeaders = { "x-test-role": "owner" };
  const get = (path: string) => app.request(path, { headers: ownerHeaders });

  expect((await upload("unassigned")).status).toBe(403);
  expect((await upload("member")).status).toBe(403);
  expect((await upload("owner", "Not a ZIP archive")).status).toBe(400);

  const oversized = zipSync({ "large.md": strToU8("x".repeat(60000)) }).slice().buffer;
  expect((await upload("admin", oversized)).status).toBe(400);
  const invalidSize = zipSync({ "note.md": strToU8("note") }, { level: 0 }).slice();
  const directory = invalidSize.length - 22 - 46 - "note.md".length;
  invalidSize[directory + 24] = 1;
  expect((await upload("admin", invalidSize.buffer)).status).toBe(400);
  const imported = await upload("owner");
  expect(imported.status).toBe(200);
  expect(await imported.json()).toEqual({ imported: 2, skipped: 0, collections: 1 });

  const replayed = await upload("admin");
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toMatchObject({ imported: 0, skipped: 2 });

  expect(await (await get("/api/sessions")).json()).toMatchObject({ total_count: 0 });
  const documents = (await (
    await get("/api/sessions?scope=documents")
  ).json()) as ListSessionsResult;
  expect(documents.total_count).toBe(1);
  const collection = documents.sessions[0]!;
  expect(collection).toMatchObject({
    harness: "Librarian 1.x",
    title: "1.x vault: infrastructure (2 memories)",
    turn_count: 2,
  });

  const collision = await app.request("/transcript", {
    method: "POST",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      conv_id: collection.session_id,
      harness: "codex",
      turns: [{ role: "user", text: "wrong session" }],
    }),
  });
  expect(await collision.text()).toContain("RESERVED_CONV_ID");
  const session = await get(`/api/sessions/${encodeURIComponent(collection.session_id)}`);
  expect(await session.json()).toMatchObject({
    turns: expect.arrayContaining([
      expect.objectContaining({
        role: "assistant",
        ts: startedAt,
        text: deployNote.replace(secret, "[REDACTED:github-token]"),
      }),
      expect.objectContaining({ role: "assistant", text: databaseNote }),
    ]),
  });

  const search = await app.request("/mcp", {
    method: "POST",
    headers: { ...ownerHeaders, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_sessions", arguments: { query: "canary" } },
    }),
  });
  const result = (await search.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(result.result.isError).toBe(false);
  expect(JSON.parse(result.result.content[0]!.text)).toMatchObject({
    total_matches: 1,
    matches: [{ session_id: collection.session_id }],
  });

  const revision = zipSync({
    "infrastructure/deploy.md": strToU8("# Revised deployment"),
  }).slice().buffer;
  expect(await (await upload("owner", revision)).json()).toMatchObject({ imported: 1 });
  const updated = await get(`/api/sessions/${encodeURIComponent(collection.session_id)}`);
  expect(
    ((await updated.json()) as { turns: { text: string }[] }).turns.map((t) => t.text),
  ).toEqual(["# Revised deployment", databaseNote]);

  const folders = zipSync({
    "primer.md": strToU8("# Root"),
    "infrastructure/db/primer.md": strToU8("# Nested"),
  }).slice().buffer;
  expect(await (await upload("admin", folders)).json()).toEqual({
    imported: 2,
    skipped: 0,
    collections: 2,
  });
  expect(await (await upload("admin", folders)).json()).toEqual({
    imported: 0,
    skipped: 2,
    collections: 2,
  });
  const allDocs = (await (await get("/api/sessions?scope=documents")).json()) as ListSessionsResult;
  expect(allDocs.sessions.map((s) => s.project).sort()).toEqual([
    "/",
    "infrastructure",
    "infrastructure/db",
  ]);
}
