import { MIGRATION_0001_STATEMENTS } from "./migrations/0001_initial.js";
import type { SqlDb } from "./types.js";

export type Migration = readonly string[] | ((db: SqlDb) => void);

export interface MigrateOptions {
  /** Clock for `schema_migrations.applied_at` (injectable for tests). */
  now?: () => string;
  /** Override migration list (tests only; defaults to `MIGRATIONS`). */
  migrations?: readonly Migration[];
}

/**
 * Forward-only numbered schema migrations.
 * Append new entries at the end; never mutate a shipped migration.
 */
export const MIGRATIONS: readonly Migration[] = [
  MIGRATION_0001_STATEMENTS,
  ["ALTER TABLE turns ADD COLUMN document_key TEXT"],
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS.length;

const CREATE_SCHEMA_MIGRATIONS = `CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
)`;

/**
 * Read the current applied schema version without mutating the database.
 * Returns `0` when `schema_migrations` does not exist yet.
 * Cloudflare Durable Object SQLite refuses `PRAGMA user_version` (`SQLITE_AUTH`),
 * so both Node and workerd track versions in `schema_migrations`.
 */
export function getSchemaVersion(db: SqlDb): number {
  const { rows: tableRows } = db.queryReadOnly<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  if (tableRows.length === 0) return 0;

  const { rows } = db.queryReadOnly<{ v: number | null }>(
    "SELECT MAX(version) AS v FROM schema_migrations",
  );
  const raw = rows[0]?.v;
  return raw === null || raw === undefined ? 0 : Number(raw);
}

function readVersionInTx(db: SqlDb): number {
  const { rows } = db.exec<{ v: number | null }>("SELECT MAX(version) AS v FROM schema_migrations");
  const raw = rows[0]?.v;
  return raw === null || raw === undefined ? 0 : Number(raw);
}

/**
 * Bring `db` up to the latest schema version. Idempotent no-op when already current.
 * Checks version and applies all pending migrations inside a synchronous atomic
 * transaction so concurrent startups cannot race and any failed migration rolls back.
 * Throws if the database is ahead of `migrations.length` (forward-only).
 */
export function migrate(db: SqlDb, options: MigrateOptions = {}): number {
  const migrations = options.migrations ?? MIGRATIONS;
  const now = options.now ?? (() => new Date().toISOString());
  const targetVersion = migrations.length;

  return db.transaction(() => {
    db.exec(CREATE_SCHEMA_MIGRATIONS);
    const current = readVersionInTx(db);
    if (current > targetVersion) {
      throw new Error(
        `Database schema version ${current} is newer than supported version ${targetVersion}. Upgrade The Librarian before opening this database.`,
      );
    }
    for (let version = current + 1; version <= targetVersion; version += 1) {
      const migration = migrations[version - 1];
      if (!migration) {
        throw new Error(`Missing migration entry for version ${version}`);
      }
      if (typeof migration === "function") {
        migration(db);
      } else {
        for (const statement of migration) {
          db.exec(statement);
        }
      }
      db.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
        version,
        now(),
      ]);
    }
    return targetVersion;
  });
}
