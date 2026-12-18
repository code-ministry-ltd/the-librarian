// Usage & Spend Dashboard — backed by pre-aggregated `usage_daily`:
// Month picker, 12-month trend, daily stacked sparkline, platform (harness) breakdown
// with click-to-drill-down per model, cache hit rate + USD savings, project/machine/member
// filters, spend by member (org shelves) and by project, top sessions clickable into L2, and
// full editable model pricing table.

import { DocumentationLink } from "../components/DocumentationLink.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import type { DimensionBreakdownItem, ModelPrice } from "@the-librarian/core";
import { DailyStackedChart, MonthlyTrendChart } from "../components/Charts.js";
import { EmptyState } from "../components/EmptyState.js";
import type { LibrarianApiClient } from "../lib/api.js";
import { formatPercent, formatShortDate, formatTokens, formatUsd } from "../lib/format.js";
import type { ColorScheme } from "../lib/theme.js";

interface UsageViewProps {
  api: LibrarianApiClient;
  theme: ColorScheme;
  onOpenSession: (sessionId: string) => void;
  /** Display name for a member id (Cloud org shelves pass member emails). */
  memberLabel?: ((memberId: string) => string) | undefined;
}

function BreakdownTable({
  title,
  dimension,
  rows,
  label,
  onSelect,
}: {
  title: string;
  dimension: string;
  rows: readonly DimensionBreakdownItem[];
  label: (key: string) => string;
  onSelect: (key: string) => void;
}) {
  return (
    <section className="rr-section" aria-label={title}>
      <div className="rr-section-head">
        <h2 style={{ fontSize: "1.05rem" }}>{title}</h2>
      </div>
      <div className="rr-table-wrap">
        <table className="rr-table">
          <thead>
            <tr>
              <th>{dimension}</th>
              <th className="rr-num">Calls</th>
              <th className="rr-num">Tokens</th>
              <th className="rr-num">Cache Hit %</th>
              <th className="rr-num">Cost</th>
              <th className="rr-num">Saved</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key || "(none)"}>
                <td>
                  {r.key ? (
                    <button
                      type="button"
                      className="rr-btn rr-btn-ghost rr-btn-sm rr-mono"
                      style={{ padding: 0, textAlign: "left" }}
                      title={`Filter by this ${dimension.toLowerCase()}`}
                      onClick={() => onSelect(r.key)}
                    >
                      {label(r.key)}
                    </button>
                  ) : (
                    <span className="rr-muted">(none or private)</span>
                  )}
                </td>
                <td className="rr-num">{r.calls.toLocaleString("en-US")}</td>
                <td className="rr-num">{formatTokens(r.total_tokens)}</td>
                <td className="rr-num">{formatPercent(r.cache_hit_rate)}</td>
                <td className="rr-num">{formatUsd(r.cost_usd)}</td>
                <td className="rr-num">{formatUsd(r.cache_savings_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function UsageView({ api, theme, onOpenSession, memberLabel }: UsageViewProps) {
  const labelForMember = memberLabel ?? ((id: string) => id);
  const qc = useQueryClient();

  const [month, setMonth] = useState("");
  const [project, setProject] = useState("");
  const [harness, setHarness] = useState("");
  const [machine, setMachine] = useState("");
  const [memberId, setMemberId] = useState("");
  const [expandedHarness, setExpandedHarness] = useState<string | null>(null);

  // Editable model pricing draft state.
  const [showPricingEditor, setShowPricingEditor] = useState(false);
  const [newModelId, setNewModelId] = useState("");
  const [priceDraft, setPriceDraft] = useState<ModelPrice>({
    inputUncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
  });
  const [pricingStatus, setPricingStatus] = useState<string | null>(null);

  const usageQuery = useQuery({
    queryKey: ["usage-analytics", { month, project, harness, machine, memberId }],
    queryFn: () =>
      api.getUsageAnalytics({
        month: month || undefined,
        project: project || undefined,
        harness: harness || undefined,
        machine: machine || undefined,
        member_id: memberId || undefined,
      }),
  });

  const pricingQuery = useQuery({
    queryKey: ["pricing-table"],
    queryFn: () => api.getPricing(),
    enabled: showPricingEditor,
  });

  const savePricingMutation = useMutation({
    mutationFn: (overrides: Record<string, ModelPrice>) => api.savePricing(overrides),
    onSuccess: () => {
      setPricingStatus("Saved pricing overrides.");
      setNewModelId("");
      void qc.invalidateQueries({ queryKey: ["pricing-table"] });
      void qc.invalidateQueries({ queryKey: ["usage-analytics"] });
    },
    onError: (err) => {
      setPricingStatus(err instanceof Error ? err.message : "Failed to save pricing.");
    },
  });

  const mergedPricingRows = useMemo(() => {
    const pData = pricingQuery.data;
    if (!pData) return [];
    const keys = new Set<string>([...Object.keys(pData.defaults), ...Object.keys(pData.overrides)]);
    return Array.from(keys)
      .sort((a, b) => a.localeCompare(b))
      .map((modelKey) => {
        const hasOverride = Object.prototype.hasOwnProperty.call(pData.overrides, modelKey);
        const hasDefault = Object.prototype.hasOwnProperty.call(pData.defaults, modelKey);
        const effective = (hasOverride ? pData.overrides[modelKey] : pData.defaults[modelKey])!;
        return { modelKey, hasOverride, hasDefault, price: effective };
      });
  }, [pricingQuery.data]);

  const data = usageQuery.data;

  return (
    <div>
      <header className="rr-page-head">
        <div>
          <h1 className="rr-page-title">Usage &amp; Spend</h1>
          <span className="rr-muted">
            Pre-aggregated daily token rollups across platforms, models, cache hits, and estimated
            USD spend.
          </span>
        </div>
        <div className="rr-meta-row">
          <DocumentationLink path="/guides/dashboard/#token--cost-analytics" />
          <button type="button" className="rr-btn" onClick={() => setShowPricingEditor((v) => !v)}>
            {showPricingEditor ? "Close Pricing Table" : "Edit Model Pricing"}
          </button>
        </div>
      </header>

      <div className="rr-toolbar">
        <label className="rr-field">
          <span className="rr-label">Month</span>
          <select
            className="rr-select rr-mono"
            value={month || data?.month || ""}
            onChange={(e) => setMonth(e.target.value)}
          >
            {(data?.facets.months.length ? data.facets.months : [data?.month ?? ""]).map((m) =>
              m ? (
                <option key={m} value={m}>
                  {m}
                </option>
              ) : null,
            )}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Project</span>
          <select
            className="rr-select rr-mono"
            value={project}
            onChange={(e) => setProject(e.target.value)}
          >
            <option value="">All projects</option>
            {(data?.facets.projects ?? []).map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Platform</span>
          <select
            className="rr-select rr-mono"
            value={harness}
            onChange={(e) => setHarness(e.target.value)}
          >
            <option value="">All platforms</option>
            {(data?.facets.harnesses ?? []).map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>

        <label className="rr-field">
          <span className="rr-label">Machine</span>
          <select
            className="rr-select rr-mono"
            value={machine}
            onChange={(e) => setMachine(e.target.value)}
          >
            <option value="">All machines</option>
            {(data?.facets.machines ?? []).map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>

        {(data?.facets.members.length ?? 0) > 0 ? (
          <label className="rr-field">
            <span className="rr-label">Member</span>
            <select
              className="rr-select rr-mono"
              value={memberId}
              onChange={(e) => setMemberId(e.target.value)}
            >
              <option value="">All members</option>
              {(data?.facets.members ?? []).map((m) => (
                <option key={m} value={m}>
                  {labelForMember(m)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>

      {showPricingEditor && pricingQuery.data ? (
        <section className="rr-section" aria-label="Editable model pricing table">
          <div className="rr-section-head">
            <div>
              <h2 style={{ fontSize: "1.1rem" }}>Model Pricing Table ($ per 1M tokens)</h2>
              <span className="rr-muted">
                Built-in table version <span className="rr-mono">{pricingQuery.data.version}</span>.
                Click any model below to edit its rate, or add a custom canonical model ID. Local
                models default to $0.00.
              </span>
            </div>
          </div>

          {pricingStatus ? <div className="rr-notice">{pricingStatus}</div> : null}

          <form
            className="rr-toolbar"
            style={{ marginBottom: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              const id = newModelId.trim();
              if (!id) return;
              savePricingMutation.mutate({
                ...pricingQuery.data.overrides,
                [id]: priceDraft,
              });
            }}
          >
            <label className="rr-field" style={{ flex: "1 1 180px" }}>
              <span className="rr-label">Canonical Model ID</span>
              <input
                type="text"
                className="rr-input rr-mono"
                value={newModelId}
                onChange={(e) => setNewModelId(e.target.value)}
                placeholder="e.g. opus-4.6 or qwen3.8-flash-next"
                required
              />
            </label>
            {(
              [
                ["inputUncached", "Input"],
                ["cacheRead", "Cache Read"],
                ["cacheWrite", "Cache Write"],
                ["output", "Output"],
              ] as const
            ).map(([field, label]) => (
              <label key={field} className="rr-field" style={{ width: 105 }}>
                <span className="rr-label">{label} $/1M</span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  className="rr-input rr-mono"
                  value={priceDraft[field]}
                  onChange={(e) =>
                    setPriceDraft((prev) => ({
                      ...prev,
                      [field]: Math.max(0, Number(e.target.value) || 0),
                    }))
                  }
                />
              </label>
            ))}
            <button
              type="submit"
              className="rr-btn rr-btn-primary"
              disabled={savePricingMutation.isPending}
            >
              Save Rate
            </button>
          </form>

          <div className="rr-table-wrap">
            <table className="rr-table">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Source</th>
                  <th className="rr-num">Input</th>
                  <th className="rr-num">Cache Read</th>
                  <th className="rr-num">Cache Write</th>
                  <th className="rr-num">Output</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {mergedPricingRows.map((row) => (
                  <tr
                    key={row.modelKey}
                    data-selected={newModelId === row.modelKey ? "true" : undefined}
                  >
                    <td className="rr-mono">{row.modelKey}</td>
                    <td>
                      <span
                        className={`rr-pill ${row.hasOverride ? "rr-pill-accent" : "rr-pill-copper"}`}
                      >
                        {row.hasOverride ? "override" : "default"}
                      </span>
                    </td>
                    <td className="rr-num">{formatUsd(row.price.inputUncached)}</td>
                    <td className="rr-num">{formatUsd(row.price.cacheRead)}</td>
                    <td className="rr-num">{formatUsd(row.price.cacheWrite)}</td>
                    <td className="rr-num">{formatUsd(row.price.output)}</td>
                    <td className="rr-num">
                      <div className="rr-meta-row" style={{ justifyContent: "flex-end" }}>
                        <button
                          type="button"
                          className="rr-btn rr-btn-sm"
                          onClick={() => {
                            setNewModelId(row.modelKey);
                            setPriceDraft({ ...row.price });
                          }}
                        >
                          Edit
                        </button>
                        {row.hasOverride ? (
                          <button
                            type="button"
                            className="rr-btn rr-btn-sm rr-btn-danger"
                            onClick={() => {
                              const next = { ...pricingQuery.data.overrides };
                              delete next[row.modelKey];
                              savePricingMutation.mutate(next);
                            }}
                          >
                            {row.hasDefault ? "Reset" : "Remove"}
                          </button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {usageQuery.isError ? (
        <div className="rr-notice rr-notice-danger" role="alert">
          {usageQuery.error instanceof Error
            ? usageQuery.error.message
            : "Failed to load usage analytics."}
        </div>
      ) : usageQuery.isLoading ? (
        <p className="rr-muted">Consulting daily rollups…</p>
      ) : !data || data.overview.calls === 0 ? (
        <EmptyState
          theme={theme}
          title="No token telemetry yet"
          body="Once harnesses ship usage events (including anonymous private-mode counts), monthly spend, cache hit rates, and per-model breakdowns appear here."
        />
      ) : (
        <>
          <section className="rr-kpi-grid" aria-label="Monthly overview metrics">
            <div className="rr-kpi">
              <span className="rr-label">Total Tokens ({data.month})</span>
              <div className="rr-kpi-value">{formatTokens(data.overview.total_tokens)}</div>
              <div className="rr-kpi-sub">
                {data.overview.calls.toLocaleString("en-US")} calls · out/in{" "}
                {(data.overview.output_input_ratio * 100).toFixed(1)}%
              </div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">Cache Hit Rate</span>
              <div className="rr-kpi-value">{formatPercent(data.overview.cache_hit_rate)}</div>
              <div className="rr-kpi-sub">
                {formatTokens(data.overview.cache_read)} read /{" "}
                {formatTokens(data.overview.input_uncached)} miss
              </div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">Estimated Spend</span>
              <div className="rr-kpi-value">{formatUsd(data.overview.cost_usd)}</div>
              <div className="rr-kpi-sub">
                Saved {formatUsd(data.overview.cache_savings_usd)} via cache
              </div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">Private Mode Share</span>
              <div className="rr-kpi-value">{data.overview.private_calls} calls</div>
              <div className="rr-kpi-sub">
                {formatTokens(data.overview.private_tokens)} anonymous tokens
              </div>
            </div>
          </section>

          <div className="rr-chart-grid">
            <section className="rr-section">
              <div className="rr-section-head">
                <h2 style={{ fontSize: "1.05rem" }}>12-Month Trend</h2>
              </div>
              <MonthlyTrendChart
                data={data.monthly_trend}
                selectedMonth={data.month}
                onSelectMonth={(m) => setMonth(m)}
              />
            </section>

            <section className="rr-section">
              <div className="rr-section-head">
                <h2 style={{ fontSize: "1.05rem" }}>Daily Token Mix ({data.month})</h2>
              </div>
              <DailyStackedChart data={data.daily_sparkline} />
            </section>
          </div>

          <section className="rr-section">
            <div className="rr-section-head">
              <div>
                <h2 style={{ fontSize: "1.05rem" }}>
                  Platform Breakdown (Click to Drill Down by Model)
                </h2>
              </div>
            </div>
            <div className="rr-table-wrap">
              <table className="rr-table">
                <thead>
                  <tr>
                    <th>Platform / Model</th>
                    <th className="rr-num">Calls</th>
                    <th className="rr-num">Cache Read</th>
                    <th className="rr-num">Input Miss</th>
                    <th className="rr-num">Output</th>
                    <th className="rr-num">Cache Hit %</th>
                    <th className="rr-num">Cost</th>
                    <th className="rr-num">Saved</th>
                  </tr>
                </thead>
                <tbody>
                  {data.platforms.map((plat) => {
                    const isOpen = expandedHarness === plat.harness;
                    return (
                      <Fragment key={plat.harness}>
                        <tr
                          data-selected={isOpen ? "true" : undefined}
                          style={{ cursor: "pointer" }}
                          onClick={() => setExpandedHarness(isOpen ? null : plat.harness)}
                        >
                          <td>
                            <button
                              type="button"
                              className="rr-btn rr-btn-ghost rr-btn-sm rr-mono"
                              aria-expanded={isOpen}
                              onClick={(e) => {
                                e.stopPropagation();
                                setExpandedHarness(isOpen ? null : plat.harness);
                              }}
                            >
                              {isOpen ? "▾" : "▸"} {plat.harness}
                            </button>
                            <span className="rr-mono rr-muted" style={{ marginLeft: 6 }}>
                              ({plat.models.length} {plat.models.length === 1 ? "model" : "models"})
                            </span>
                          </td>
                          <td className="rr-num">{plat.calls.toLocaleString("en-US")}</td>
                          <td className="rr-num">{formatTokens(plat.cache_read)}</td>
                          <td className="rr-num">{formatTokens(plat.input_uncached)}</td>
                          <td className="rr-num">{formatTokens(plat.output + plat.reasoning)}</td>
                          <td className="rr-num">{formatPercent(plat.cache_hit_rate)}</td>
                          <td className="rr-num">{formatUsd(plat.cost_usd)}</td>
                          <td className="rr-num">{formatUsd(plat.cache_savings_usd)}</td>
                        </tr>
                        {isOpen
                          ? plat.models.map((m) => (
                              <tr key={`${plat.harness}-${m.model}`}>
                                <td style={{ paddingLeft: 34 }} className="rr-mono">
                                  {m.model}{" "}
                                  <span className="rr-pill rr-pill-copper">{m.cost_source}</span>
                                </td>
                                <td className="rr-num">{m.calls.toLocaleString("en-US")}</td>
                                <td className="rr-num">{formatTokens(m.cache_read)}</td>
                                <td className="rr-num">{formatTokens(m.input_uncached)}</td>
                                <td className="rr-num">{formatTokens(m.output + m.reasoning)}</td>
                                <td className="rr-num">{formatPercent(m.cache_hit_rate)}</td>
                                <td className="rr-num">{formatUsd(m.cost_usd)}</td>
                                <td className="rr-num">{formatUsd(m.cache_savings_usd)}</td>
                              </tr>
                            ))
                          : null}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {data.breakdowns.members.length > 0 ? (
            <BreakdownTable
              title={`Spend by Member (${data.month})`}
              dimension="Member"
              rows={data.breakdowns.members}
              label={labelForMember}
              onSelect={setMemberId}
            />
          ) : null}

          {data.breakdowns.projects.length > 1 ? (
            <BreakdownTable
              title={`Spend by Project (${data.month})`}
              dimension="Project"
              rows={data.breakdowns.projects}
              label={(p) => p}
              onSelect={setProject}
            />
          ) : null}

          {data.top_sessions.length > 0 ? (
            <section className="rr-section">
              <div className="rr-section-head">
                <h2 style={{ fontSize: "1.05rem" }}>Top Sessions ({data.month})</h2>
              </div>
              <div className="rr-table-wrap">
                <table className="rr-table">
                  <thead>
                    <tr>
                      <th>Session</th>
                      <th>Platform</th>
                      <th>Project</th>
                      <th>Date</th>
                      <th className="rr-num">Calls</th>
                      <th className="rr-num">Tokens</th>
                      <th className="rr-num">Cache %</th>
                      <th className="rr-num">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.top_sessions.map((s) => (
                      <tr key={s.session_id}>
                        <td>
                          <button
                            type="button"
                            className="rr-btn rr-btn-ghost rr-btn-sm"
                            style={{ padding: 0, textAlign: "left", color: "var(--ink-accent)" }}
                            onClick={() => onOpenSession(s.session_id)}
                          >
                            {s.title ?? s.session_id}
                          </button>
                        </td>
                        <td className="rr-mono">{s.harness}</td>
                        <td className="rr-mono">{s.project ?? "—"}</td>
                        <td className="rr-mono">{formatShortDate(s.started_at)}</td>
                        <td className="rr-num">{s.calls}</td>
                        <td className="rr-num">{formatTokens(s.total_tokens)}</td>
                        <td className="rr-num">{formatPercent(s.cache_hit_rate)}</td>
                        <td className="rr-num">{formatUsd(s.cost_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      )}
    </div>
  );
}
