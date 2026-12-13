import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { SqlDb, SqlParam, SqlQueryResult, SqlRow } from "../../src/db/types.js";

interface NodeSqlDbHandle {
  db: SqlDb;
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
  // Queries that produce result columns (SELECT, EXPLAIN) return rows via .all();
  // write statements (DDL, INSERT/UPDATE/DELETE) execute via .run().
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
 * Create a real Node 24 `node:sqlite` database backed by a temp file so we also
 * exercise a dedicated OS-level `readOnly: true` connection for `queryReadOnly`.
 */
export function createNodeSqlDb(): NodeSqlDbHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-core-node-"));
  const filePath = path.join(dir, "librarian.sqlite");

  const rw = new DatabaseSync(filePath, { enableForeignKeyConstraints: true });
  rw.exec("PRAGMA journal_mode = WAL");
  rw.exec("PRAGMA foreign_keys = ON");

  const ro = new DatabaseSync(filePath, { readOnly: true });
  let txDepth = 0;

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
      return executeStatement<T>(ro, sql, params);
    },
  };

  return {
    db,
    close: () => {
      ro.close();
      rw.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
