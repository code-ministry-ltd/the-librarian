import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  openConfigStore,
  openNodeSqliteDb,
  startLibrarianServer,
  V1DataDirError,
} from "../src/index.js";

// A Librarian 1.x data folder must never be used, or written to, by 2.x.

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Path → SHA-256 of every file under `dir` (and the folder list), to prove nothing changed. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(full);
      } else {
        out[rel] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      }
    }
  };
  walk(dir);
  return out;
}

/** A 1.54-style data folder: Markdown vault plus the 1.x key and settings files. */
function makeV1DataDir(): string {
  const dir = makeTempDir("librarian-v1-data-");
  fs.mkdirSync(path.join(dir, "vault", "infrastructure"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "vault", "infrastructure", "tailscale.md"),
    '---\nid: "mem_1"\ntags:\n  - "network"\ncategory: "infrastructure"\n---\nUse the tailnet.\n',
  );
  fs.writeFileSync(path.join(dir, "secret.key"), "not-a-real-key\n");
  fs.writeFileSync(path.join(dir, "settings.json"), "{}\n");
  return dir;
}

/** An early-1.x data folder: only the retired SQLite backend's database, no vault. */
function makeRetiredV1SqliteDir(): string {
  const dir = makeTempDir("librarian-v1-sqlite-");
  const db = new DatabaseSync(path.join(dir, "librarian.sqlite"));
  db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, body TEXT)");
  db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at TEXT)");
  db.exec("INSERT INTO memories VALUES ('m1', 'remember this')");
  db.close();
  return dir;
}

describe("2.x refuses a Librarian 1.x data folder and leaves it untouched", () => {
  it("openConfigStore refuses a 1.54 vault folder without writing config.json", () => {
    const dir = makeV1DataDir();
    const before = snapshot(dir);

    expect(() => openConfigStore(dir)).toThrow(V1DataDirError);
    expect(() => openConfigStore(dir)).toThrow(
      /Librarian 1\.x data.*vault, secret\.key, settings\.json/s,
    );
    expect(snapshot(dir)).toEqual(before);
  });

  it("openNodeSqliteDb refuses a 1.54 vault folder without creating librarian.sqlite", () => {
    const dir = makeV1DataDir();
    const before = snapshot(dir);

    expect(() => openNodeSqliteDb(path.join(dir, "librarian.sqlite"))).toThrow(V1DataDirError);
    expect(snapshot(dir)).toEqual(before);
  });

  it("openNodeSqliteDb refuses the retired 1.x SQLite database and leaves its bytes unchanged", () => {
    const dir = makeRetiredV1SqliteDir();
    const before = snapshot(dir);

    expect(() => openNodeSqliteDb(path.join(dir, "librarian.sqlite"))).toThrow(
      /Librarian 1\.x data.*librarian\.sqlite/s,
    );
    expect(snapshot(dir)).toEqual(before);
  });

  it("openNodeSqliteDb refuses a WAL-mode 1.x database with only a sessions table, creating no -wal/-shm files", () => {
    const dir = makeTempDir("librarian-v1-wal-");
    const db = new DatabaseSync(path.join(dir, "librarian.sqlite"));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at TEXT)");
    db.close(); // checkpoints and removes -wal/-shm
    const before = snapshot(dir);
    expect(Object.keys(before)).toEqual(["librarian.sqlite"]);

    expect(() => openNodeSqliteDb(path.join(dir, "librarian.sqlite"))).toThrow(V1DataDirError);
    expect(snapshot(dir)).toEqual(before);
  });

  it("startLibrarianServer refuses a 1.x folder before writing anything", async () => {
    const dir = makeV1DataDir();
    const before = snapshot(dir);

    await expect(startLibrarianServer({ dataDir: dir, port: 0 })).rejects.toThrow(V1DataDirError);
    expect(snapshot(dir)).toEqual(before);
  });

  it("still opens fresh and existing 2.x folders", () => {
    const dir = makeTempDir("librarian-v2-data-");
    openConfigStore(dir);
    openNodeSqliteDb(path.join(dir, "librarian.sqlite")).close();

    // Reopening a real 2.x database (sessions + schema_migrations) is not mistaken for 1.x.
    const reopened = openNodeSqliteDb(path.join(dir, "librarian.sqlite"));
    reopened.close();
    expect(() => openConfigStore(dir)).not.toThrow();
  });
});
