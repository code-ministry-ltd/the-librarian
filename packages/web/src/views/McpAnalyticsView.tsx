// Tool Usage & Search Quality Dashboard (`mcp_events`):
// Calls per tool by harness & model, SQL escape-hatch rate, repeat-search rate,
// error code breakdown, rows read/returned, and p50/p95 latency.

import { DocumentationLink } from "../components/DocumentationLink.js";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { EmptyState } from "../components/EmptyState.js";
import type { LibrarianApiClient } from "../lib/api.js";
import { formatPercent } from "../lib/format.js";
import type { ColorScheme } from "../lib/theme.js";

interface McpAnalyticsViewProps {
  api: LibrarianApiClient;
  theme: ColorScheme;
}

export function McpAnalyticsView({ api, theme }: McpAnalyticsViewProps) {
  const [month, setMonth] = useState("");
  const [harness, setHarness] = useState("");

  const mcpQuery = useQuery({
    queryKey: ["mcp-analytics", { month, harness }],
    queryFn: () =>
      api.getMcpAnalytics({
        month: month || undefined,
        harness: harness || undefined,
      }),
  });

  const data = mcpQuery.data;

  return (
    <div>
      <header className="rr-page-head">
        <div>
          <h1 className="rr-page-title">Tool Usage &amp; Search Quality</h1>
          <span className="rr-muted">
            Content-free MCP telemetry showing how agents search memory, how often they reach for
            raw SQL, and repeat-search friction.
          </span>
        </div>
        <DocumentationLink path="/guides/dashboard/#tool-usage--search-quality" />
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
          <span className="rr-label">Caller Harness</span>
          <select
            className="rr-select rr-mono"
            value={harness}
            onChange={(e) => setHarness(e.target.value)}
          >
            <option value="">All harnesses</option>
            {(data?.facets.harnesses ?? []).map((h) => (
              <option key={h} value={h}>
                {h}
              </option>
            ))}
          </select>
        </label>
      </div>

      {mcpQuery.isError ? (
        <div className="rr-notice rr-notice-danger" role="alert">
          {mcpQuery.error instanceof Error
            ? mcpQuery.error.message
            : "Failed to load MCP tool analytics."}
        </div>
      ) : mcpQuery.isLoading ? (
        <p className="rr-muted">Consulting MCP telemetry…</p>
      ) : !data || data.overview.total_calls === 0 ? (
        <EmptyState
          theme={theme}
          title="No MCP calls recorded yet"
          body="As your agents call list_sessions, search_sessions, read_session, and query_sessions, tool usage and search-quality diagnostics appear here."
        />
      ) : (
        <>
          <section className="rr-kpi-grid" aria-label="MCP tool overview metrics">
            <div className="rr-kpi">
              <span className="rr-label">MCP Calls ({data.month})</span>
              <div className="rr-kpi-value">
                {data.overview.total_calls.toLocaleString("en-US")}
              </div>
              <div className="rr-kpi-sub">
                {data.overview.ok_calls} ok · {data.overview.error_calls} errors
              </div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">SQL Escape-Hatch Rate</span>
              <div className="rr-kpi-value">{formatPercent(data.overview.sql_escape_rate)}</div>
              <div className="rr-kpi-sub">Share of calls using query_sessions</div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">Repeat-Search Rate</span>
              <div className="rr-kpi-value">{formatPercent(data.overview.repeat_search_rate)}</div>
              <div className="rr-kpi-sub">Follow-up searches within 60s</div>
            </div>
            <div className="rr-kpi">
              <span className="rr-label">Latency (p50 / p95)</span>
              <div className="rr-kpi-value">
                {data.overview.p50_ms}ms / {data.overview.p95_ms}ms
              </div>
              <div className="rr-kpi-sub">
                Avg {data.overview.avg_rows_read.toFixed(1)} rows read
              </div>
            </div>
          </section>

          <section className="rr-section">
            <div className="rr-section-head">
              <h2 style={{ fontSize: "1.05rem" }}>Calls by Tool</h2>
            </div>
            <div className="rr-table-wrap">
              <table className="rr-table">
                <thead>
                  <tr>
                    <th>MCP Tool</th>
                    <th className="rr-num">Calls</th>
                    <th className="rr-num">OK</th>
                    <th className="rr-num">Errors</th>
                    <th className="rr-num">Avg Returned</th>
                    <th className="rr-num">Avg Rows Read</th>
                    <th className="rr-num">p50</th>
                    <th className="rr-num">p95</th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_tool.map((t) => (
                    <tr key={t.tool}>
                      <td className="rr-mono">{t.tool}</td>
                      <td className="rr-num">{t.calls}</td>
                      <td className="rr-num">{t.ok_calls}</td>
                      <td className="rr-num">{t.error_calls}</td>
                      <td className="rr-num">{t.avg_rows_returned.toFixed(1)}</td>
                      <td className="rr-num">{t.avg_rows_read.toFixed(1)}</td>
                      <td className="rr-num">{t.p50_ms}ms</td>
                      <td className="rr-num">{t.p95_ms}ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="rr-section">
            <div className="rr-section-head">
              <h2 style={{ fontSize: "1.05rem" }}>By Caller Harness &amp; Model</h2>
            </div>
            <div className="rr-table-wrap">
              <table className="rr-table">
                <thead>
                  <tr>
                    <th>Harness</th>
                    <th>Model</th>
                    <th className="rr-num">Calls</th>
                    <th className="rr-num">List</th>
                    <th className="rr-num">Search</th>
                    <th className="rr-num">Read</th>
                    <th className="rr-num">SQL</th>
                    <th className="rr-num">SQL %</th>
                    <th className="rr-num">Repeat %</th>
                    <th className="rr-num">Err %</th>
                  </tr>
                </thead>
                <tbody>
                  {data.by_caller.map((c) => (
                    <tr key={`${c.harness}-${c.model}`}>
                      <td className="rr-mono">{c.harness}</td>
                      <td className="rr-mono">{c.model}</td>
                      <td className="rr-num">{c.calls}</td>
                      <td className="rr-num">{c.list_calls}</td>
                      <td className="rr-num">{c.search_calls}</td>
                      <td className="rr-num">{c.read_calls}</td>
                      <td className="rr-num">{c.sql_calls}</td>
                      <td className="rr-num">{formatPercent(c.sql_escape_rate)}</td>
                      <td className="rr-num">{formatPercent(c.repeat_search_rate)}</td>
                      <td className="rr-num">{formatPercent(c.error_rate)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {data.errors_by_code.length > 0 ? (
            <section className="rr-section">
              <div className="rr-section-head">
                <h2 style={{ fontSize: "1.05rem" }}>Errors by Code</h2>
              </div>
              <div className="rr-table-wrap">
                <table className="rr-table">
                  <thead>
                    <tr>
                      <th>Error Code</th>
                      <th className="rr-num">Count</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.errors_by_code.map((e) => (
                      <tr key={e.error_code}>
                        <td>
                          <span className="rr-pill rr-pill-danger">{e.error_code}</span>
                        </td>
                        <td className="rr-num">{e.count}</td>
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
