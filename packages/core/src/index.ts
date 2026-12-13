/**
 * @the-librarian/core — Pure Web-Standard TypeScript engine for The Librarian 2.0.
 * Zero Node.js or Cloudflare runtime imports; runs identically on Node 24 LTS and workerd.
 */
import { LATEST_SCHEMA_VERSION } from "./db/migrate.js";

export {
  getSchemaVersion,
  LATEST_SCHEMA_VERSION,
  migrate,
  MIGRATIONS,
  type MigrateOptions,
  type Migration,
} from "./db/migrate.js";
export type { SqlDb, SqlParam, SqlQueryResult, SqlRow } from "./db/types.js";
export const CORE_SCHEMA_VERSION = LATEST_SCHEMA_VERSION;
