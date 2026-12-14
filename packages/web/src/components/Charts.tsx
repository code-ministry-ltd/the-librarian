// Accessible, zero-dependency inline SVG charts for Usage & Spend analytics.
// Styled strictly in Reading Room patina & library ink tokens (flat, sharp corners).

import type { DailySparklinePoint, MonthlyTrendPoint } from "@the-librarian/core";
import { formatTokens, formatUsd } from "../lib/format.js";

export function MonthlyTrendChart({
  data,
  selectedMonth,
  onSelectMonth,
}: {
  data: readonly MonthlyTrendPoint[];
  selectedMonth: string;
  onSelectMonth: (month: string) => void;
}) {
  if (data.length === 0) {
    return <p className="rr-muted">No monthly token usage recorded yet.</p>;
  }

  const maxTokens = Math.max(1, ...data.map((d) => d.total_tokens));
  const width = 560;
  const height = 165;
  const padBottom = 26;
  const padTop = 12;
  const plotH = height - padBottom - padTop;
  const gap = 8;
  const barW = Math.max(14, Math.floor((width - gap * (data.length + 1)) / data.length));

  return (
    <div>
      <svg
        className="rr-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`12-month token usage trend (${data.length} months)`}
      >
        <line
          x1={0}
          y1={height - padBottom}
          x2={width}
          y2={height - padBottom}
          stroke="var(--rr-hairline-strong)"
          strokeWidth={1}
        />
        {data.map((d, idx) => {
          const h = Math.max(2, Math.round((d.total_tokens / maxTokens) * plotH));
          const x = gap + idx * (barW + gap);
          const y = height - padBottom - h;
          const active = d.month === selectedMonth;
          return (
            <g key={d.month} style={{ cursor: "pointer" }} onClick={() => onSelectMonth(d.month)}>
              <title>{`${d.month}: ${formatTokens(d.total_tokens)} tokens · ${formatUsd(d.cost_usd)} · ${d.calls} calls`}</title>
              <rect
                x={x}
                y={y}
                width={barW}
                height={h}
                fill={active ? "var(--ink-accent)" : "var(--ink-copper)"}
                opacity={active ? 1 : 0.65}
              />
              <text
                x={x + barW / 2}
                y={height - 8}
                textAnchor="middle"
                fill="var(--rr-ink-muted)"
                fontFamily="var(--font-mono)"
                fontSize={10}
              >
                {d.month.slice(5)}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="rr-legend">
        <span>
          <span className="rr-swatch" style={{ background: "var(--ink-accent)" }} />
          Selected month ({selectedMonth})
        </span>
        <span>
          <span className="rr-swatch" style={{ background: "var(--ink-copper)", opacity: 0.7 }} />
          Prior months (click bar to inspect)
        </span>
      </div>
    </div>
  );
}

export function DailyStackedChart({ data }: { data: readonly DailySparklinePoint[] }) {
  if (data.length === 0) {
    return <p className="rr-muted">No daily activity in the selected month.</p>;
  }

  const maxTokens = Math.max(1, ...data.map((d) => d.total_tokens));
  const width = 560;
  const height = 165;
  const padBottom = 26;
  const padTop = 12;
  const plotH = height - padBottom - padTop;
  const gap = 3;
  const barW = Math.max(6, Math.floor((width - gap * (data.length + 1)) / data.length));

  return (
    <div>
      <svg
        className="rr-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Daily stacked token breakdown across ${data.length} active days`}
      >
        <line
          x1={0}
          y1={height - padBottom}
          x2={width}
          y2={height - padBottom}
          stroke="var(--rr-hairline-strong)"
          strokeWidth={1}
        />
        {data.map((d, idx) => {
          const x = gap + idx * (barW + gap);
          const segments = [
            { val: d.cache_read, fill: "var(--chart-cache-read)" },
            { val: d.input_uncached, fill: "var(--chart-input)" },
            { val: d.cache_write, fill: "var(--chart-cache-write)" },
            { val: d.output + d.reasoning, fill: "var(--chart-output)" },
          ];
          let cursorY = height - padBottom;
          const showLabel = data.length <= 16 || idx % Math.ceil(data.length / 10) === 0;
          return (
            <g key={d.day}>
              <title>{`${d.day}: ${formatTokens(d.total_tokens)} total (cache read ${formatTokens(d.cache_read)}, uncached ${formatTokens(d.input_uncached)}, write ${formatTokens(d.cache_write)}, output ${formatTokens(d.output + d.reasoning)}) · ${formatUsd(d.cost_usd)}`}</title>
              {segments.map((seg, sIdx) => {
                if (seg.val <= 0) return null;
                const segH = Math.max(1, (seg.val / maxTokens) * plotH);
                cursorY -= segH;
                return (
                  <rect key={sIdx} x={x} y={cursorY} width={barW} height={segH} fill={seg.fill} />
                );
              })}
              {showLabel ? (
                <text
                  x={x + barW / 2}
                  y={height - 8}
                  textAnchor="middle"
                  fill="var(--rr-ink-muted)"
                  fontFamily="var(--font-mono)"
                  fontSize={10}
                >
                  {d.day.slice(8)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <div className="rr-legend">
        <span>
          <span className="rr-swatch" style={{ background: "var(--chart-cache-read)" }} />
          Cache hit
        </span>
        <span>
          <span className="rr-swatch" style={{ background: "var(--chart-input)" }} />
          Input (miss)
        </span>
        <span>
          <span className="rr-swatch" style={{ background: "var(--chart-cache-write)" }} />
          Cache write
        </span>
        <span>
          <span className="rr-swatch" style={{ background: "var(--chart-output)" }} />
          Output + reasoning
        </span>
      </div>
    </div>
  );
}
