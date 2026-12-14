// Full JSONL and atomic SQLite snapshot export for self-hosted servers (spec §4, §9).

import fs from "node:fs";
import path from "node:path";
import type { SqlDb, SqlRow } from "@the-librarian/core";
import type { NodeSqliteHandle } from "./sqlite-db.js";

/**
 * Build a complete NDJSON / JSONL export containing every session, verbatim turn,
 * raw usage event, and pre-aggregated `usage_daily` rollup (preserving historical
 * analytics even after optional retention pruning; zero secrets ever live in SQLite).
 */
export function buildJsonlExport(db: SqlDb): string {
  const lines: string[] = [];

  const sessions = db.queryReadOnly<SqlRow>(
    `SELECT id, member_id, harness, project, machine, started_at, ended_at,
            last_seq, last_compaction_seq, turn_count, first_prompt, title, summary, settled_at, source
     FROM sessions
     ORDER BY started_at ASC`,
  ).rows;

  for (const s of sessions) {
    lines.push(JSON.stringify({ type: "session", ...s }));
  }

  const turns = db.queryReadOnly<SqlRow>(
    `SELECT id, session_id, seq, role, ts, text, tool_name, tool_ok
     FROM turns
     ORDER BY session_id ASC, seq ASC`,
  ).rows;

  for (const t of turns) {
    lines.push(JSON.stringify({ type: "turn", ...t }));
  }

  const usage = db.queryReadOnly<SqlRow>(
    `SELECT id, session_id, member_id, is_private, ts, day, month, harness, provider,
            model_raw, model, project, machine, input_uncached, cache_read, cache_write,
            output, reasoning, cost_usd
     FROM usage_events
     ORDER BY ts ASC`,
  ).rows;

  for (const u of usage) {
    lines.push(JSON.stringify({ type: "usage_event", ...u }));
  }

  const daily = db.queryReadOnly<SqlRow>(
    `SELECT day, month, member_id, harness, model, project, machine,
            call_count, input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact
     FROM usage_daily
     ORDER BY day ASC, harness ASC, model ASC`,
  ).rows;

  for (const d of daily) {
    lines.push(JSON.stringify({ type: "usage_daily", ...d }));
  }

  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

/**
 * Produce an atomic, consistent SQLite snapshot via `VACUUM INTO` inside a private
 * `0o700` directory next to the database file (preventing world-readable `/tmp` TOCTOU
 * exposure on multi-user hosts) and return its bytes.
 */
export function buildSqliteBackupBuffer(sqlite: NodeSqliteHandle): Buffer {
  const baseDir = path.dirname(sqlite.dbPath);
  const tmpDir = fs.mkdtempSync(path.join(baseDir, ".librarian-backup-"));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const tmpFile = path.join(tmpDir, "backup.sqlite");
    sqlite.backupTo(tmpFile);
    return fs.readFileSync(tmpFile);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp snapshot directory.
    }
  }
}
