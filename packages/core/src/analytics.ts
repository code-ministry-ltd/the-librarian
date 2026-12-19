// Fast analytics SQL over pre-aggregated `usage_daily` & `mcp_events` (spec §7.1, §7.2).
//
// Dashboards read dozens of pre-aggregated `usage_daily` rows rather than scanning
// raw `usage_events`, keeping Cloudflare DO `rowsRead` and latency near-zero.

import type { SqlDb, SqlParam, SqlRow } from "./db/types.js";
import { estimateUsageCost, resolveModelPrice, type ModelPrice } from "./model-pricing.js";

export const PRICING_OVERRIDES_META_KEY = "model_pricing_overrides";

export interface UsageAnalyticsFilter {
  /** Target month (`YYYY-MM`); defaults to latest month with data or current UTC month. */
  month?: string | undefined;
  project?: string | undefined;
  harness?: string | undefined;
  machine?: string | undefined;
  member_id?: string | undefined;
  /** Optional model pricing overrides; when omitted, read from `meta`. */
  pricingOverrides?: Readonly<Record<string, ModelPrice>> | undefined;
  /** Clock override for default month selection in tests. */
  nowIso?: string | undefined;
}

export interface TokenBucketSummary {
  calls: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
  cache_savings_usd: number;
}

export interface ModelBreakdownItem extends TokenBucketSummary {
  model: string;
  cost_source: "exact" | "estimated" | "mixed" | "unknown";
}

export interface PlatformBreakdownItem extends TokenBucketSummary {
  harness: string;
  models: ModelBreakdownItem[];
}

/** Spend for one member (org shelves) or one project; `key` is the member id or project. */
export interface DimensionBreakdownItem extends TokenBucketSummary {
  key: string;
}

export interface DailySparklinePoint {
  day: string;
  calls: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
  cache_savings_usd: number;
}

export interface MonthlyTrendPoint {
  month: string;
  calls: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
  cache_savings_usd: number;
}

export interface TopSessionUsageItem {
  session_id: string;
  started_at: string;
  harness: string;
  project: string | null;
  machine: string | null;
  title: string | null;
  calls: number;
  total_tokens: number;
  cache_hit_rate: number;
  cost_usd: number;
}

export interface UsageAnalyticsResult {
  month: string;
  overview: TokenBucketSummary & {
    output_input_ratio: number;
    private_calls: number;
    private_tokens: number;
  };
  monthly_trend: MonthlyTrendPoint[];
  daily_sparkline: DailySparklinePoint[];
  platforms: PlatformBreakdownItem[];
  /** Per-member spend (only rows with a member id, i.e. org shelves) and per-project spend. */
  breakdowns: {
    members: DimensionBreakdownItem[];
    projects: DimensionBreakdownItem[];
  };
  top_sessions: TopSessionUsageItem[];
  facets: {
    months: string[];
    projects: string[];
    harnesses: string[];
    machines: string[];
    members: string[];
  };
}

interface DailyAggRow extends SqlRow {
  day: string;
  month: string;
  harness: string;
  model: string;
  member_id: string;
  project: string;
  has_exact: number;
  call_count: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  cost_usd_exact: number;
}

interface MonthAggRow extends SqlRow {
  month: string;
  model: string;
  has_exact: number;
  call_count: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  cost_usd_exact: number;
}

interface TopSessionRow extends SqlRow {
  session_id: string;
  started_at: string;
  harness: string;
  project: string | null;
  machine: string | null;
  title: string | null;
  first_prompt: string | null;
  model: string;
  has_exact: number;
  call_count: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  cost_usd_exact: number;
}

interface ComputedRowContribution {
  call_count: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  total_tokens: number;
  costUsd: number;
  savingsUsd: number;
  costSource: "exact" | "estimated" | "unknown";
}

function cleanOpt(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function emptyBucket(): TokenBucketSummary {
  return {
    calls: 0,
    input_uncached: 0,
    cache_read: 0,
    cache_write: 0,
    output: 0,
    reasoning: 0,
    total_tokens: 0,
    cache_hit_rate: 0,
    cost_usd: 0,
    cache_savings_usd: 0,
  };
}

function computeRowContribution(
  row: {
    call_count: number;
    input_uncached: number;
    cache_read: number;
    cache_write: number;
    output: number;
    reasoning: number;
    cost_usd_exact: number;
    has_exact: number;
  },
  model: string,
  priceCache: Map<string, ModelPrice | null>,
  overrides: Readonly<Record<string, ModelPrice>> | undefined,
): ComputedRowContribution {
  let price = priceCache.get(model);
  if (price === undefined) {
    price = resolveModelPrice(model, overrides);
    priceCache.set(model, price);
  }
  const exactCost = row.has_exact === 1 ? row.cost_usd_exact : null;
  const est = estimateUsageCost(
    {
      inputUncached: row.input_uncached,
      cacheRead: row.cache_read,
      cacheWrite: row.cache_write,
      output: row.output,
      reasoning: row.reasoning,
    },
    price,
    exactCost,
  );
  return {
    call_count: row.call_count,
    input_uncached: row.input_uncached,
    cache_read: row.cache_read,
    cache_write: row.cache_write,
    output: row.output,
    reasoning: row.reasoning,
    total_tokens:
      row.input_uncached + row.cache_read + row.cache_write + row.output + row.reasoning,
    costUsd: est.costUsd,
    savingsUsd: est.cacheSavingsUsd,
    costSource: est.costSource,
  };
}

function applyContribution(target: TokenBucketSummary, c: ComputedRowContribution): void {
  target.calls += c.call_count;
  target.input_uncached += c.input_uncached;
  target.cache_read += c.cache_read;
  target.cache_write += c.cache_write;
  target.output += c.output;
  target.reasoning += c.reasoning;
  target.total_tokens += c.total_tokens;
  target.cost_usd = roundUsd(target.cost_usd + c.costUsd);
  target.cache_savings_usd = roundUsd(target.cache_savings_usd + c.savingsUsd);

  const totalInput = target.input_uncached + target.cache_read + target.cache_write;
  target.cache_hit_rate = totalInput > 0 ? target.cache_read / totalInput : 0;
}

const FORBIDDEN_PRICING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const MAX_PRICING_OVERRIDE_ENTRIES = 200;
export const MAX_PRICING_KEY_LENGTH = 128;

function isValidPricingKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_PRICING_KEY_LENGTH && !FORBIDDEN_PRICING_KEYS.has(key);
}

function isValidModelPrice(value: unknown): value is ModelPrice {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  for (const field of ["inputUncached", "cacheRead", "cacheWrite", "output"] as const) {
    if (typeof v[field] !== "number" || !Number.isFinite(v[field]) || (v[field] as number) < 0) {
      return false;
    }
  }
  return true;
}

function copyModelPrice(v: ModelPrice): ModelPrice {
  return {
    inputUncached: v.inputUncached,
    cacheRead: v.cacheRead,
    cacheWrite: v.cacheWrite,
    output: v.output,
  };
}

/** Read user-configured model pricing overrides from `meta`. */
export function readPricingOverrides(db: SqlDb): Record<string, ModelPrice> {
  const row = db.queryReadOnly<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, [
    PRICING_OVERRIDES_META_KEY,
  ]).rows[0];
  if (!row?.value) return {};
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ModelPrice> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_PRICING_OVERRIDE_ENTRIES) break;
      const key = k.trim();
      if (isValidPricingKey(key) && isValidModelPrice(v)) {
        out[key] = copyModelPrice(v);
        count += 1;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Persist user-configured model pricing overrides into `meta`. */
export function writePricingOverrides(
  db: SqlDb,
  overrides: Readonly<Record<string, ModelPrice>>,
): Record<string, ModelPrice> {
  const entries = Object.entries(overrides);
  if (entries.length > MAX_PRICING_OVERRIDE_ENTRIES) {
    throw new Error(
      `Too many pricing overrides (${entries.length}); maximum is ${MAX_PRICING_OVERRIDE_ENTRIES}.`,
    );
  }
  const sanitized: Record<string, ModelPrice> = {};
  for (const [k, v] of entries) {
    const key = k.trim();
    if (!isValidPricingKey(key) || !isValidModelPrice(v)) {
      throw new Error(`Invalid pricing override for model '${k}'.`);
    }
    sanitized[key] = copyModelPrice(v);
  }
  db.exec(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [PRICING_OVERRIDES_META_KEY, JSON.stringify(sanitized)],
  );
  return sanitized;
}

function previousMonthsWindow(endMonth: string, count: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(endMonth);
  if (!match) return "0000-00";
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const start = new Date(Date.UTC(year, monthIdx - (count - 1), 1));
  return `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Compute full Usage & Spend analytics for a selected month (backed by `usage_daily`):
 * - monthly overview (tokens, cache hit rate, USD cost + cache savings, output/input ratio, private share)
 * - 12-month trend
 * - daily sparkline for the selected month
 * - platform (harness) breakdown with per-model drill-down
 * - top sessions for the selected month (clickable to L2)
 * - filter facets (`months`, `projects`, `harnesses`, `machines`, `members`).
 */
export function getUsageAnalytics(
  db: SqlDb,
  filter: UsageAnalyticsFilter = {},
): UsageAnalyticsResult {
  const overrides = filter.pricingOverrides ?? readPricingOverrides(db);
  const nowIso = filter.nowIso ?? new Date().toISOString();

  // Facets come straight from compact `usage_daily` distinct values.
  const months = db
    .queryReadOnly<{ month: string }>(
      `SELECT DISTINCT month FROM usage_daily ORDER BY month DESC LIMIT 36`,
    )
    .rows.map((r) => r.month);
  const projects = db
    .queryReadOnly<{ project: string }>(
      `SELECT DISTINCT project FROM usage_daily WHERE project != '' ORDER BY project ASC`,
    )
    .rows.map((r) => r.project);
  const harnesses = db
    .queryReadOnly<{ harness: string }>(
      `SELECT DISTINCT harness FROM usage_daily ORDER BY harness ASC`,
    )
    .rows.map((r) => r.harness);
  const machines = db
    .queryReadOnly<{ machine: string }>(
      `SELECT DISTINCT machine FROM usage_daily WHERE machine != '' ORDER BY machine ASC`,
    )
    .rows.map((r) => r.machine);
  const members = db
    .queryReadOnly<{ member_id: string }>(
      `SELECT DISTINCT member_id FROM usage_daily WHERE member_id != '' ORDER BY member_id ASC`,
    )
    .rows.map((r) => r.member_id);

  const requestedMonth = cleanOpt(filter.month);
  const targetMonth =
    requestedMonth && /^\d{4}-\d{2}$/.test(requestedMonth)
      ? requestedMonth
      : (months[0] ?? nowIso.slice(0, 7));

  const dimWhere: string[] = [];
  const dimParams: SqlParam[] = [];
  const project = cleanOpt(filter.project);
  if (project) {
    dimWhere.push("project = ?");
    dimParams.push(project);
  }
  const harness = cleanOpt(filter.harness)?.toLowerCase();
  if (harness) {
    dimWhere.push("harness = ?");
    dimParams.push(harness);
  }
  const machine = cleanOpt(filter.machine);
  if (machine) {
    dimWhere.push("machine = ?");
    dimParams.push(machine);
  }
  const memberId = cleanOpt(filter.member_id);
  if (memberId) {
    dimWhere.push("member_id = ?");
    dimParams.push(memberId);
  }
  const dimSql = dimWhere.length > 0 ? `AND ${dimWhere.join(" AND ")}` : "";

  const priceCache = new Map<string, ModelPrice | null>();

  // 1. Selected month's daily rows from `usage_daily`, partitioned by whether
  //    exact provider cost is present so exact rows never suppress estimated rows.
  const monthRows = db.queryReadOnly<DailyAggRow>(
    `SELECT day, month, harness, model, member_id, project,
            CASE WHEN cost_usd_exact > 0 THEN 1 ELSE 0 END AS has_exact,
            SUM(call_count) AS call_count,
            SUM(input_uncached) AS input_uncached,
            SUM(cache_read) AS cache_read,
            SUM(cache_write) AS cache_write,
            SUM(output) AS output,
            SUM(reasoning) AS reasoning,
            SUM(cost_usd_exact) AS cost_usd_exact
     FROM usage_daily
     WHERE month = ? ${dimSql}
     GROUP BY day, month, harness, model, member_id, project, has_exact
     ORDER BY day ASC`,
    [targetMonth, ...dimParams],
  ).rows;

  const overviewBase = emptyBucket();

  const dayMap = new Map<string, DailySparklinePoint>();
  const platformMap = new Map<
    string,
    {
      summary: TokenBucketSummary;
      models: Map<string, { summary: TokenBucketSummary; sources: Set<string> }>;
    }
  >();

  const memberMap = new Map<string, TokenBucketSummary>();
  const projectMap = new Map<string, TokenBucketSummary>();
  const addTo = (map: Map<string, TokenBucketSummary>, key: string, c: ComputedRowContribution) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = emptyBucket();
      map.set(key, bucket);
    }
    applyContribution(bucket, c);
  };

  for (const row of monthRows) {
    const contrib = computeRowContribution(row, row.model, priceCache, overrides);
    applyContribution(overviewBase, contrib);
    if (row.member_id) addTo(memberMap, row.member_id, contrib);
    addTo(projectMap, row.project ?? "", contrib);

    let dayEntry = dayMap.get(row.day);
    if (!dayEntry) {
      dayEntry = { day: row.day, ...emptyBucket() };
      dayMap.set(row.day, dayEntry);
    }
    applyContribution(dayEntry, contrib);

    let plat = platformMap.get(row.harness);
    if (!plat) {
      plat = { summary: emptyBucket(), models: new Map() };
      platformMap.set(row.harness, plat);
    }
    applyContribution(plat.summary, contrib);

    let mod = plat.models.get(row.model);
    if (!mod) {
      mod = { summary: emptyBucket(), sources: new Set() };
      plat.models.set(row.model, mod);
    }
    applyContribution(mod.summary, contrib);
    mod.sources.add(contrib.costSource);
  }

  // Exact private share from indexed `usage_events` (`is_private = 1`),
  // never inferred from `project = ''` (which also matches projectless public sessions).
  let privateCalls = 0;
  let privateTokens = 0;
  if (!project) {
    const privWhere: string[] = ["month = ?", "is_private = 1"];
    const privParams: SqlParam[] = [targetMonth];
    if (harness) {
      privWhere.push("harness = ?");
      privParams.push(harness);
    }
    if (machine) {
      privWhere.push("machine = ?");
      privParams.push(machine);
    }
    if (memberId) {
      privWhere.push("member_id = ?");
      privParams.push(memberId);
    }
    const privRow = db.queryReadOnly<{ private_calls: number; private_tokens: number }>(
      `SELECT COUNT(*) AS private_calls,
              COALESCE(SUM(input_uncached + cache_read + cache_write + output + reasoning), 0) AS private_tokens
       FROM usage_events
       WHERE ${privWhere.join(" AND ")}`,
      privParams,
    ).rows[0];
    privateCalls = privRow?.private_calls ?? 0;
    privateTokens = privRow?.private_tokens ?? 0;
  }

  const totalInput =
    overviewBase.input_uncached + overviewBase.cache_read + overviewBase.cache_write;
  const totalOutput = overviewBase.output + overviewBase.reasoning;
  const outputInputRatio = totalInput > 0 ? totalOutput / totalInput : 0;

  const platforms: PlatformBreakdownItem[] = Array.from(platformMap.entries())
    .map(([h, p]) => {
      const models: ModelBreakdownItem[] = Array.from(p.models.entries())
        .map(([model, m]) => {
          const costSource: ModelBreakdownItem["cost_source"] =
            m.sources.size === 1
              ? (Array.from(m.sources)[0] as "exact" | "estimated" | "unknown")
              : "mixed";
          return { model, ...m.summary, cost_source: costSource };
        })
        .sort((a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens);
      return { harness: h, ...p.summary, models };
    })
    .sort((a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens);

  const byCost = (map: Map<string, TokenBucketSummary>): DimensionBreakdownItem[] =>
    Array.from(map.entries())
      .map(([key, summary]) => ({ key, ...summary }))
      .sort((a, b) => b.cost_usd - a.cost_usd || b.total_tokens - a.total_tokens);
  const breakdowns = { members: byCost(memberMap), projects: byCost(projectMap) };

  // 2. 12-month trend from `usage_daily` (also partitioned by `has_exact`).
  const startMonth = previousMonthsWindow(targetMonth, 12);
  const trendRows = db.queryReadOnly<MonthAggRow>(
    `SELECT month, model,
            CASE WHEN cost_usd_exact > 0 THEN 1 ELSE 0 END AS has_exact,
            SUM(call_count) AS call_count,
            SUM(input_uncached) AS input_uncached,
            SUM(cache_read) AS cache_read,
            SUM(cache_write) AS cache_write,
            SUM(output) AS output,
            SUM(reasoning) AS reasoning,
            SUM(cost_usd_exact) AS cost_usd_exact
     FROM usage_daily
     WHERE month >= ? AND month <= ? ${dimSql}
     GROUP BY month, model, has_exact
     ORDER BY month ASC`,
    [startMonth, targetMonth, ...dimParams],
  ).rows;

  const trendMap = new Map<string, TokenBucketSummary>();
  for (const row of trendRows) {
    let bucket = trendMap.get(row.month);
    if (!bucket) {
      bucket = emptyBucket();
      trendMap.set(row.month, bucket);
    }
    applyContribution(bucket, computeRowContribution(row, row.model, priceCache, overrides));
  }
  const monthlyTrend: MonthlyTrendPoint[] = Array.from(trendMap.entries()).map(([m, b]) => ({
    month: m,
    calls: b.calls,
    total_tokens: b.total_tokens,
    cache_hit_rate: b.cache_hit_rate,
    cost_usd: b.cost_usd,
    cache_savings_usd: b.cache_savings_usd,
  }));

  // 3. Top sessions for the selected month (scoped by `usage_month` index, non-private only).
  const sessWhere: string[] = ["u.month = ?", "u.session_id IS NOT NULL"];
  const sessParams: SqlParam[] = [targetMonth];
  if (project) {
    sessWhere.push("u.project = ?");
    sessParams.push(project);
  }
  if (harness) {
    sessWhere.push("u.harness = ?");
    sessParams.push(harness);
  }
  if (machine) {
    sessWhere.push("u.machine = ?");
    sessParams.push(machine);
  }
  if (memberId) {
    sessWhere.push("u.member_id = ?");
    sessParams.push(memberId);
  }

  const topSessionRows = db.queryReadOnly<TopSessionRow>(
    `SELECT
       u.session_id,
       s.started_at,
       s.harness,
       s.project,
       s.machine,
       s.title,
       s.first_prompt,
       u.model,
       CASE WHEN u.cost_usd IS NOT NULL THEN 1 ELSE 0 END AS has_exact,
       COUNT(*) AS call_count,
       SUM(u.input_uncached) AS input_uncached,
       SUM(u.cache_read) AS cache_read,
       SUM(u.cache_write) AS cache_write,
       SUM(u.output) AS output,
       SUM(u.reasoning) AS reasoning,
       SUM(COALESCE(u.cost_usd, 0)) AS cost_usd_exact
     FROM usage_events u
     JOIN sessions s ON s.id = u.session_id
     WHERE ${sessWhere.join(" AND ")}
     GROUP BY u.session_id, u.model, has_exact`,
    sessParams,
  ).rows;

  const sessionMap = new Map<
    string,
    {
      started_at: string;
      harness: string;
      project: string | null;
      machine: string | null;
      title: string | null;
      summary: TokenBucketSummary;
    }
  >();
  for (const row of topSessionRows) {
    let entry = sessionMap.get(row.session_id);
    if (!entry) {
      entry = {
        started_at: row.started_at,
        harness: row.harness,
        project: row.project,
        machine: row.machine,
        title: row.title ?? row.first_prompt ?? null,
        summary: emptyBucket(),
      };
      sessionMap.set(row.session_id, entry);
    }
    applyContribution(entry.summary, computeRowContribution(row, row.model, priceCache, overrides));
  }

  const topSessions: TopSessionUsageItem[] = Array.from(sessionMap.entries())
    .map(([sessionId, s]) => ({
      session_id: sessionId,
      started_at: s.started_at,
      harness: s.harness,
      project: s.project,
      machine: s.machine,
      title: s.title,
      calls: s.summary.calls,
      total_tokens: s.summary.total_tokens,
      cache_hit_rate: s.summary.cache_hit_rate,
      cost_usd: s.summary.cost_usd,
    }))
    .sort((a, b) => b.total_tokens - a.total_tokens || b.cost_usd - a.cost_usd)
    .slice(0, 10);

  return {
    month: targetMonth,
    overview: {
      ...overviewBase,
      output_input_ratio: outputInputRatio,
      private_calls: privateCalls,
      private_tokens: privateTokens,
    },
    monthly_trend: monthlyTrend,
    daily_sparkline: Array.from(dayMap.values()),
    platforms,
    breakdowns,
    top_sessions: topSessions,
    facets: {
      months,
      projects,
      harnesses,
      machines,
      members,
    },
  };
}

// ---------------------------------------------------------------------------
// MCP Tool-Usage & Search-Quality Analytics (`mcp_events`)
// ---------------------------------------------------------------------------

export interface McpAnalyticsFilter {
  month?: string | undefined;
  harness?: string | undefined;
  member_id?: string | undefined;
  nowIso?: string | undefined;
}

export interface McpToolBreakdownItem {
  tool: string;
  calls: number;
  ok_calls: number;
  error_calls: number;
  avg_rows_returned: number;
  avg_rows_read: number;
  p50_ms: number;
  p95_ms: number;
}

export interface McpCallerBreakdownItem {
  harness: string;
  model: string;
  calls: number;
  list_calls: number;
  search_calls: number;
  read_calls: number;
  sql_calls: number;
  sql_escape_rate: number;
  repeat_search_rate: number;
  error_rate: number;
}

export interface McpAnalyticsResult {
  month: string;
  overview: {
    total_calls: number;
    ok_calls: number;
    error_calls: number;
    error_rate: number;
    sql_escape_rate: number;
    repeat_search_rate: number;
    avg_rows_returned: number;
    avg_rows_read: number;
    p50_ms: number;
    p95_ms: number;
  };
  by_tool: McpToolBreakdownItem[];
  by_caller: McpCallerBreakdownItem[];
  errors_by_code: { error_code: string; count: number }[];
  facets: {
    months: string[];
    harnesses: string[];
    members: string[];
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * Compute MCP tool-usage and search-quality metrics for a selected month
 * (backed by `mcp_events` indexed on `(month, harness, tool)`).
 */
export function getMcpAnalytics(db: SqlDb, filter: McpAnalyticsFilter = {}): McpAnalyticsResult {
  const nowIso = filter.nowIso ?? new Date().toISOString();
  const months = db
    .queryReadOnly<{ month: string }>(
      `SELECT DISTINCT month FROM mcp_events ORDER BY month DESC LIMIT 36`,
    )
    .rows.map((r) => r.month);
  const harnesses = db
    .queryReadOnly<{ harness: string }>(
      `SELECT DISTINCT harness FROM mcp_events WHERE harness IS NOT NULL ORDER BY harness ASC`,
    )
    .rows.map((r) => r.harness);
  const members = db
    .queryReadOnly<{ member_id: string }>(
      `SELECT DISTINCT member_id FROM mcp_events WHERE member_id IS NOT NULL ORDER BY member_id ASC`,
    )
    .rows.map((r) => r.member_id);

  const requestedMonth = cleanOpt(filter.month);
  const targetMonth =
    requestedMonth && /^\d{4}-\d{2}$/.test(requestedMonth)
      ? requestedMonth
      : (months[0] ?? nowIso.slice(0, 7));

  const where: string[] = ["month = ?"];
  const params: SqlParam[] = [targetMonth];
  const harness = cleanOpt(filter.harness)?.toLowerCase();
  if (harness) {
    where.push("harness = ?");
    params.push(harness);
  }
  const memberId = cleanOpt(filter.member_id);
  if (memberId) {
    where.push("member_id = ?");
    params.push(memberId);
  }

  interface McpEventRow extends SqlRow {
    harness: string | null;
    model: string | null;
    tool: string;
    ok: number;
    error_code: string | null;
    rows_returned: number;
    rows_read: number;
    duration_ms: number;
    consecutive_search: number;
  }

  const rows = db.queryReadOnly<McpEventRow>(
    `SELECT harness, model, tool, ok, error_code, rows_returned, rows_read, duration_ms, consecutive_search
     FROM mcp_events
     WHERE ${where.join(" AND ")}`,
    params,
  ).rows;

  let okCalls = 0;
  let errorCalls = 0;
  let sqlCalls = 0;
  let searchCalls = 0;
  let repeatSearches = 0;
  let sumReturned = 0;
  let sumRead = 0;
  const allDurations: number[] = [];

  const toolMap = new Map<
    string,
    {
      calls: number;
      ok: number;
      err: number;
      returned: number;
      read: number;
      durations: number[];
    }
  >();
  const callerMap = new Map<
    string,
    {
      harness: string;
      model: string;
      calls: number;
      list: number;
      search: number;
      repeatSearch: number;
      read: number;
      sql: number;
      err: number;
    }
  >();
  const errorMap = new Map<string, number>();

  for (const r of rows) {
    if (r.ok === 1) okCalls += 1;
    else {
      errorCalls += 1;
      const code = r.error_code ?? "UNKNOWN";
      errorMap.set(code, (errorMap.get(code) ?? 0) + 1);
    }
    if (r.tool === "query_sessions") sqlCalls += 1;
    if (r.tool === "search_sessions") {
      searchCalls += 1;
      if (r.consecutive_search > 1) repeatSearches += 1;
    }
    sumReturned += r.rows_returned;
    sumRead += r.rows_read;
    allDurations.push(r.duration_ms);

    let t = toolMap.get(r.tool);
    if (!t) {
      t = { calls: 0, ok: 0, err: 0, returned: 0, read: 0, durations: [] };
      toolMap.set(r.tool, t);
    }
    t.calls += 1;
    if (r.ok === 1) t.ok += 1;
    else t.err += 1;
    t.returned += r.rows_returned;
    t.read += r.rows_read;
    t.durations.push(r.duration_ms);

    const h = r.harness ?? "unknown";
    const m = r.model ?? "unknown";
    const callerKey = `${h}\0${m}`;
    let c = callerMap.get(callerKey);
    if (!c) {
      c = {
        harness: h,
        model: m,
        calls: 0,
        list: 0,
        search: 0,
        repeatSearch: 0,
        read: 0,
        sql: 0,
        err: 0,
      };
      callerMap.set(callerKey, c);
    }
    c.calls += 1;
    if (r.tool === "list_sessions") c.list += 1;
    else if (r.tool === "search_sessions") {
      c.search += 1;
      if (r.consecutive_search > 1) c.repeatSearch += 1;
    } else if (r.tool === "read_session") c.read += 1;
    else if (r.tool === "query_sessions") c.sql += 1;
    if (r.ok !== 1) c.err += 1;
  }

  allDurations.sort((a, b) => a - b);
  const totalCalls = rows.length;

  const byTool: McpToolBreakdownItem[] = Array.from(toolMap.entries())
    .map(([tool, t]) => {
      t.durations.sort((a, b) => a - b);
      return {
        tool,
        calls: t.calls,
        ok_calls: t.ok,
        error_calls: t.err,
        avg_rows_returned: t.calls > 0 ? t.returned / t.calls : 0,
        avg_rows_read: t.calls > 0 ? t.read / t.calls : 0,
        p50_ms: percentile(t.durations, 50),
        p95_ms: percentile(t.durations, 95),
      };
    })
    .sort((a, b) => b.calls - a.calls);

  const byCaller: McpCallerBreakdownItem[] = Array.from(callerMap.values())
    .map((c) => ({
      harness: c.harness,
      model: c.model,
      calls: c.calls,
      list_calls: c.list,
      search_calls: c.search,
      read_calls: c.read,
      sql_calls: c.sql,
      sql_escape_rate: c.calls > 0 ? c.sql / c.calls : 0,
      repeat_search_rate: c.search > 0 ? c.repeatSearch / c.search : 0,
      error_rate: c.calls > 0 ? c.err / c.calls : 0,
    }))
    .sort((a, b) => b.calls - a.calls);

  const errorsByCode = Array.from(errorMap.entries())
    .map(([error_code, count]) => ({ error_code, count }))
    .sort((a, b) => b.count - a.count);

  return {
    month: targetMonth,
    overview: {
      total_calls: totalCalls,
      ok_calls: okCalls,
      error_calls: errorCalls,
      error_rate: totalCalls > 0 ? errorCalls / totalCalls : 0,
      sql_escape_rate: totalCalls > 0 ? sqlCalls / totalCalls : 0,
      repeat_search_rate: searchCalls > 0 ? repeatSearches / searchCalls : 0,
      avg_rows_returned: totalCalls > 0 ? sumReturned / totalCalls : 0,
      avg_rows_read: totalCalls > 0 ? sumRead / totalCalls : 0,
      p50_ms: percentile(allDurations, 50),
      p95_ms: percentile(allDurations, 95),
    },
    by_tool: byTool,
    by_caller: byCaller,
    errors_by_code: errorsByCode,
    facets: {
      months,
      harnesses,
      members,
    },
  };
}
