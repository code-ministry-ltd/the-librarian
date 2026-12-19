import { DurableObject } from "cloudflare:workers";
import type { SqlDb, SqlParam, SqlQueryResult, SqlRow } from "../../src/db/types.js";

/** Wrap a Cloudflare Durable Object's `ctx.storage` into `@the-librarian/core`'s `SqlDb`. */
export function createWorkerdSqlDb(storage: DurableObjectStorage): SqlDb {
  const runQuery = <T extends SqlRow = SqlRow>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): SqlQueryResult<T> => {
    const cursor = storage.sql.exec(sql, ...params);
    const rows = cursor.toArray() as unknown as T[];
    return {
      rows,
      rowsRead: cursor.rowsRead,
      rowsWritten: cursor.rowsWritten,
    };
  };

  return {
    exec: runQuery,
    transaction<T>(fn: () => T): T {
      return storage.transactionSync(fn);
    },
    queryReadOnly: runQuery,
  };
}

export class TestLibrarianDO extends DurableObject {
  getSqlDb(): SqlDb {
    return createWorkerdSqlDb(this.ctx.storage);
  }
}

export default {
  fetch(): Response {
    return new Response("ok");
  },
};
