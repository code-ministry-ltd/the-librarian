// Background maintenance pass for self-hosted Node server: when `retention_days` is set, delete
// expired sessions (cascading turns + FTS5 + raw usage_events) and keep `usage_daily` rollups.

import { readShelfSettings, type SqlDb } from "@the-librarian/core";

export const DEFAULT_MAINTENANCE_INTERVAL_MS = 60 * 1000; // 1 minute

export interface MaintenancePassResult {
  prunedSessions: number;
}

export interface MaintenanceOptions {
  db: SqlDb;
  nowMs?: number | undefined;
}

/** Run one deterministic maintenance pass. Exported so functional tests need no timers. */
export async function runMaintenancePass(
  options: MaintenanceOptions,
): Promise<MaintenancePassResult> {
  const nowMs = options.nowMs ?? Date.now();
  const settings = readShelfSettings(options.db);
  let prunedSessions = 0;
  if (settings.retention_days !== null && settings.retention_days >= 1) {
    const retentionCutoffIso = new Date(nowMs - settings.retention_days * 86_400_000).toISOString();
    const deleted = options.db.exec(
      `DELETE FROM sessions WHERE source <> 'document' AND COALESCE(ended_at, started_at) < ?`,
      [retentionCutoffIso],
    );
    prunedSessions = deleted.rowsWritten;
  }

  return { prunedSessions };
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
      return { prunedSessions: 0 };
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
        // Fail-soft: never crash the background server on transient errors.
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
