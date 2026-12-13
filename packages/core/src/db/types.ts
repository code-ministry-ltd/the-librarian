/** Primitive value bindable to SQLite parameters in both Node 24 and workerd. */
export type SqlParam = string | number | Uint8Array | null;

/** Plain record returned by a SQLite query row. */
export type SqlRow = Record<string, unknown>;

/** Result of executing a single SQL statement, including row-read/write telemetry. */
export interface SqlQueryResult<T extends SqlRow = SqlRow> {
  rows: T[];
  rowsRead: number;
  rowsWritten: number;
}

/**
 * Synchronous SQLite 3 + FTS5 adapter seam implemented by:
 * - Node 24 LTS `node:sqlite` (`DatabaseSync`, with a dedicated `readOnly: true` connection)
 * - Cloudflare Durable Objects (`ctx.storage.sql` + `ctx.storage.transactionSync`)
 */
export interface SqlDb {
  /** Execute a single parameterized SQL statement (read or write). */
  exec<T extends SqlRow = SqlRow>(sql: string, params?: readonly SqlParam[]): SqlQueryResult<T>;

  /** Execute `fn` inside a synchronous atomic transaction; rolls back if `fn` throws. */
  transaction<T>(fn: () => T): T;

  /**
   * Execute a single read-only query (`SELECT` or `EXPLAIN QUERY PLAN`).
   * - Self-hosted Node 24 enforces read-only at the SQLite connection level (`readOnly: true`).
   *   Note: because Node uses a separate read-only connection, uncommitted writes inside an
   *   active `db.transaction()` are not visible to `queryReadOnly()` — use `exec()` inside
   *   write transactions.
   * - Cloudflare Durable Objects share `ctx.storage.sql`; read-only enforcement is handled by
   *   `sql-guard` before calling `queryReadOnly()`.
   */
  queryReadOnly<T extends SqlRow = SqlRow>(
    sql: string,
    params?: readonly SqlParam[],
  ): SqlQueryResult<T>;
}
