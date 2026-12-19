// Background maintenance pass for self-hosted Node server:
// 1. Optional retention pruner (`retention_days` in shelf settings): runs FIRST so expired
//    sessions are deleted before wasting LLM titling calls on them, cascading turns + FTS5 +
//    raw usage_events while preserving `usage_daily` analytics rollups.
// 2. Settle idle sessions (default 30 min) and optionally generate bounded title + 2-line summary
//    ONLY when `summaries_enabled` is true and a titler LLM is configured (otherwise zero-AI fallback).

import {
  readShelfSettings,
  titleSession,
  type LlmClient,
  type SqlDb,
  type SqlRow,
} from "@the-librarian/core";

export const DEFAULT_SETTLE_IDLE_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_MAINTENANCE_INTERVAL_MS = 60 * 1000; // 1 minute
const MAX_SESSIONS_PER_TICK = 10;

export interface MaintenancePassResult {
  settledCount: number;
  llmTitledCount: number;
  prunedSessions: number;
}

export interface MaintenanceOptions {
  db: SqlDb;
  getLlmClient: () => LlmClient | null;
  settleIdleMs?: number | undefined;
  nowMs?: number | undefined;
}

interface UnsettledSessionRow extends SqlRow {
  id: string;
}

/**
 * Run one deterministic maintenance tick (retention prune first, then settle/title).
 * Exported directly so functional tests verify settling, titling, and pruning without timers.
 */
export async function runMaintenancePass(
  options: MaintenanceOptions,
): Promise<MaintenancePassResult> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const settleIdleMs = options.settleIdleMs ?? DEFAULT_SETTLE_IDLE_MS;
  const idleCutoffIso = new Date(nowMs - settleIdleMs).toISOString();

  const settings = readShelfSettings(options.db);

  // 1. Optional retention pruner runs FIRST (preserves `usage_daily` rollups).
  let prunedSessions = 0;
  if (settings.retention_days !== null && settings.retention_days >= 1) {
    const retentionCutoffIso = new Date(nowMs - settings.retention_days * 86_400_000).toISOString();
    const deleted = options.db.exec(
      `DELETE FROM sessions WHERE source <> 'document' AND COALESCE(ended_at, started_at) < ?`,
      [retentionCutoffIso],
    );
    prunedSessions = deleted.rowsWritten;
  }

  // 2. Settle remaining sessions that have been idle >= settleIdleMs.
  const llmClient = settings.summaries_enabled ? options.getLlmClient() : null;
  const unsettled = options.db.queryReadOnly<UnsettledSessionRow>(
    `SELECT id
     FROM sessions
     WHERE settled_at IS NULL
       AND COALESCE(ended_at, started_at) <= ?
     ORDER BY COALESCE(ended_at, started_at) ASC
     LIMIT ?`,
    [idleCutoffIso, MAX_SESSIONS_PER_TICK],
  ).rows;

  let settledCount = 0;
  let llmTitledCount = 0;

  for (const row of unsettled) {
    const res = await titleSession(options.db, row.id, { llmClient, nowIso });
    if (res) {
      settledCount += 1;
      if (res.source === "llm") llmTitledCount += 1;
    }
  }

  return { settledCount, llmTitledCount, prunedSessions };
}

export interface MaintenanceScheduler {
  stop: () => void;
  runNow: (nowMs?: number) => Promise<MaintenancePassResult>;
}

/**
 * Start a non-overlapping periodic maintenance loop (`timer.unref()` so it never blocks exit).
 * Pass `intervalMs <= 0` to disable automatic timers while retaining `runNow()` with overlap protection.
 */
export function startMaintenanceScheduler(
  options: MaintenanceOptions & { intervalMs?: number | undefined },
): MaintenanceScheduler {
  const intervalMs = options.intervalMs ?? DEFAULT_MAINTENANCE_INTERVAL_MS;
  let running = false;
  let stopped = false;

  const tick = async (overrideNowMs?: number): Promise<MaintenancePassResult> => {
    if (running || stopped) {
      return { settledCount: 0, llmTitledCount: 0, prunedSessions: 0 };
    }
    running = true;
    try {
      return await runMaintenancePass(
        overrideNowMs !== undefined ? { ...options, nowMs: overrideNowMs } : options,
      );
    } finally {
      running = false;
    }
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (intervalMs > 0) {
    timer = setInterval(() => {
      void tick().catch(() => {
        // Fail-soft: never crash the background server on transient titler errors.
      });
    }, intervalMs);
    timer.unref();
  }

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    runNow: tick,
  };
}
