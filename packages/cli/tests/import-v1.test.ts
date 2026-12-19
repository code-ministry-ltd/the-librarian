import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runImportV1 } from "../src/index.js";

describe("librarian import-v1 — Librarian 1.x memory exporter", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("exports active 1.x markdown & SQLite memories, excludes archived items, redacts secrets, and guides running `librarian import`", async () => {
    const oldDir = makeTempDir("librarian-v1-old-");
    const outDir = makeTempDir("librarian-v1-out-");
    const fakeSecret = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");

    // 1.x vault markdown memories (active + archived).
    const memDir = path.join(oldDir, "vault", "memories");
    const archDir = path.join(memDir, "archive");
    fs.mkdirSync(archDir, { recursive: true });
    fs.writeFileSync(
      path.join(memDir, "deploy-style.md"),
      [
        "---",
        'title: "Deploy Preference"',
        "status: active",
        "tags: [ops, deploy]",
        "---",
        `Always use rebase merges. Never use ${fakeSecret}.`,
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(memDir, "old-note.md"),
      '---\ntitle: "Superseded Note"\nstatus: archived\n---\nShould not appear.\n',
    );
    fs.writeFileSync(
      path.join(archDir, "archived.md"),
      '---\ntitle: "Folder Archived"\n---\nAlso excluded.\n',
    );

    // 1.x SQLite database with one extra active memory + one duplicate title + one archived.
    const { DatabaseSync } = (await import("node:sqlite")) as unknown as {
      DatabaseSync: new (p: string) => { exec: (sql: string) => void; close: () => void };
    };
    const db = new DatabaseSync(path.join(oldDir, "librarian.db"));
    db.exec(`
      CREATE TABLE memories (id TEXT, title TEXT, body TEXT, tags TEXT, status TEXT, archived_at TEXT);
      INSERT INTO memories VALUES ('m1', 'Deploy Preference', 'Duplicate from DB', '["ops"]', 'active', NULL);
      INSERT INTO memories VALUES ('m2', 'Testing Rule', 'Prefer functional tests against real SQLite.', '["testing"]', 'active', NULL);
      INSERT INTO memories VALUES ('m3', 'Old Archived', 'Gone', '[]', 'active', '2026-01-01T00:00:00Z');
    `);
    db.close();

    const outPath = path.join(outDir, "exported.md");
    const logs: string[] = [];
    const res = await runImportV1(oldDir, {
      outPath,
      writeOut: (l) => logs.push(l),
      writeErr: (l) => logs.push(`ERR:${l}`),
    });

    expect(res.exitCode).toBe(0);
    expect(res.count).toBe(2);
    expect(res.outPath).toBe(outPath);

    const md = fs.readFileSync(outPath, "utf8");
    expect(md).toContain("## Deploy Preference");
    expect(md).toContain("## Testing Rule");
    expect(md).toContain("[REDACTED:github-token]");
    expect(md).not.toContain(fakeSecret);
    expect(md).not.toContain("Superseded Note");
    expect(md).not.toContain("Folder Archived");
    expect(md).not.toContain("Old Archived");
    expect(fs.statSync(outPath).mode & 0o777).toBe(0o600);
    expect(logs.join("\n")).toContain("librarian import");

    // --include-archived includes archived memories too.
    const archPath = path.join(outDir, "with-archived.md");
    const withArch = await runImportV1(oldDir, {
      outPath: archPath,
      includeArchived: true,
      writeOut: () => {},
      writeErr: () => {},
    });
    expect(withArch.exitCode).toBe(0);
    expect(withArch.count).toBe(5);
  });

  it("returns exitCode 1 when the given 1.x directory does not exist", async () => {
    const errs: string[] = [];
    const res = await runImportV1("/nonexistent/librarian-v1-dir", {
      writeOut: () => {},
      writeErr: (l) => errs.push(l),
    });
    expect(res.exitCode).toBe(1);
    expect(errs.join("\n")).toContain("not found");
  });
});
