// Node 24 native `node:sqlite` adapter implementing `@the-librarian/core`'s `SqlDb`.
//
// Maintains TWO handles to the same WAL-mode SQLite file:
// - `rw`: read-write handle (`enableForeignKeyConstraints: true`) for migrations, ingest, settings
// - `ro`: dedicated OS/SQLite-level `readOnly: true` handle for `queryReadOnly()` so
//   `query_sessions` cannot mutate the database even if a parser bypass ever existed.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  migrate,
  type SqlDb,
  type SqlParam,
  type SqlQueryResult,
  type SqlRow,
} from "@the-librarian/core";
import { V1DataDirError, assertNotV1DataDir } from "./v1-data-dir.js";

export interface NodeSqliteHandle {
  readonly db: SqlDb;
  readonly dbPath: string;
  /** Create an atomic consistent snapshot of the WAL database using `VACUUM INTO`. */
  backupTo: (destPath: string) => void;
  /** Checkpoint WAL and close both read-only and read-write SQLite connections. */
  close: () => void;
}

function toNodeParams(params: readonly SqlParam[]): SQLInputValue[] {
  return params as SQLInputValue[];
}

function executeStatement<T extends SqlRow>(
  conn: DatabaseSync,
  sql: string,
  params: readonly SqlParam[] = [],
): SqlQueryResult<T> {
  const stmt = conn.prepare(sql);
  if (stmt.columns().length > 0) {
    const rows = stmt.all(...toNodeParams(params)) as T[];
    return {
      rows,
      rowsRead: rows.length,
      rowsWritten: 0,
    };
  }
  const info = stmt.run(...toNodeParams(params));
  return {
    rows: [],
    rowsRead: 0,
    rowsWritten: Number(info.changes ?? 0),
  };
}

/**
 * Throw if `dbPath` is a database left by Librarian 1.x's retired SQLite backend (it has a
 * `memories` table, or `sessions` without 2.x's `schema_migrations`). Never writes: a plain
 * read-only open of a WAL database still creates `-wal` and `-shm` files beside it, so this opens
 * it as immutable, which reads the main file only.
 */
function assertNotV1Database(dbPath: string): void {
  if (!fs.existsSync(dbPath)) return;
  const url = pathToFileURL(dbPath);
  url.searchParams.set("immutable", "1");
  const ro = new DatabaseSync(url, { readOnly: true });
  let tables: Set<string>;
  try {
    const rows = ro.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    tables = new Set(rows.map((r) => r.name));
  } finally {
    ro.close();
  }
  if (tables.has("memories") || (tables.has("sessions") && !tables.has("schema_migrations"))) {
    throw new V1DataDirError(path.dirname(dbPath), [path.basename(dbPath)]);
  }
}

/**
 * Open (or create + migrate) a self-hosted Librarian SQLite database at `dbPath`.
 */
export function openNodeSqliteDb(
  dbPath: string,
  options: { autoMigrate?: boolean | undefined } = {},
): NodeSqliteHandle {
  const resolvedPath = path.resolve(dbPath);
  assertNotV1DataDir(path.dirname(resolvedPath));
  assertNotV1Database(resolvedPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });

  const rw = new DatabaseSync(resolvedPath, { enableForeignKeyConstraints: true });
  rw.exec("PRAGMA journal_mode = WAL");
  rw.exec("PRAGMA synchronous = NORMAL");
  rw.exec("PRAGMA foreign_keys = ON");
  rw.exec("PRAGMA busy_timeout = 5000");

  let txDepth = 0;
  let ro: DatabaseSync | null = null;

  const ensureRo = (): DatabaseSync => {
    if (!ro) {
      ro = new DatabaseSync(resolvedPath, { readOnly: true });
      ro.exec("PRAGMA busy_timeout = 5000");
      ro.exec("PRAGMA query_only = ON");
    }
    return ro;
  };

  const db: SqlDb = {
    exec<T extends SqlRow = SqlRow>(
      sql: string,
      params: readonly SqlParam[] = [],
    ): SqlQueryResult<T> {
      return executeStatement<T>(rw, sql, params);
    },

    transaction<T>(fn: () => T): T {
      const savepoint = txDepth > 0 ? `sp_${txDepth}` : null;
      rw.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
      txDepth += 1;
      try {
        const result = fn();
        rw.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        try {
          rw.exec(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK");
          if (savepoint) rw.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // Preserve the original failure if rollback itself throws.
        }
        throw error;
      } finally {
        txDepth -= 1;
      }
    },

    queryReadOnly<T extends SqlRow = SqlRow>(
      sql: string,
      params: readonly SqlParam[] = [],
    ): SqlQueryResult<T> {
      return executeStatement<T>(ensureRo(), sql, params);
    },
  };

  if (options.autoMigrate !== false) {
    migrate(db);
  }
  // Open the readOnly handle eagerly after migration so file creation is guaranteed.
  ensureRo();

  let closed = false;

  return {
    db,
    dbPath: resolvedPath,
    backupTo(destPath: string) {
      const target = path.resolve(destPath);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
      }
      const stmt = rw.prepare("VACUUM INTO ?");
      stmt.run(target);
      fs.chmodSync(target, 0o600);
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        ro?.close();
      } finally {
        try {
          rw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // Best-effort checkpoint on shutdown.
        }
        rw.close();
      }
    },
  };
}
