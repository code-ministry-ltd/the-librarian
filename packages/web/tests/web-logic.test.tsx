import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  COLOR_SCHEME_STORAGE_KEY,
  computeNextStoredScheme,
  createLibrarianApiClient,
  DailyStackedChart,
  EmptyState,
  formatDateTime,
  formatPercent,
  formatTokens,
  formatUsd,
  LoginGate,
  MonthlyTrendChart,
  persistColorScheme,
  readStoredColorScheme,
  resolveRenderedScheme,
  type StorageLike,
} from "../src/index.js";

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe("@the-librarian/web pure formatters, theme state machine & SVG charts (Layer 1)", () => {
  it("follows modern-web-guidance two-state color scheme toggle (removes override when returning to OS preference)", () => {
    const storage = createMemoryStorage();
    expect(readStoredColorScheme(storage)).toBeNull();
    expect(resolveRenderedScheme(null, false)).toBe("light");
    expect(resolveRenderedScheme(null, true)).toBe("dark");

    // OS is light -> toggle stores "dark".
    const step1 = computeNextStoredScheme(null, false);
    expect(step1).toBe("dark");
    persistColorScheme(step1, storage);
    expect(readStoredColorScheme(storage)).toBe("dark");

    // OS changes to dark, then back to light: stored "dark" stays pinned until user toggles.
    expect(resolveRenderedScheme(readStoredColorScheme(storage), true)).toBe("dark");
    expect(resolveRenderedScheme(readStoredColorScheme(storage), false)).toBe("dark");

    // User toggles while OS is light -> target is "light" === OS -> override is removed (null).
    const step2 = computeNextStoredScheme(readStoredColorScheme(storage), false);
    expect(step2).toBeNull();
    persistColorScheme(step2, storage);
    expect(storage.map.has(COLOR_SCHEME_STORAGE_KEY)).toBe(false);
  });

  it("formats tokens, USD, percentages, and timestamps accurately", () => {
    expect(formatTokens(420)).toBe("420");
    expect(formatTokens(18_450)).toBe("18.4K");
    expect(formatTokens(2_340_000)).toBe("2.34M");
    expect(formatTokens(1_250_000_000)).toBe("1.25B");

    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0024)).toBe("$0.0024");
    expect(formatUsd(14.5)).toBe("$14.50");

    expect(formatPercent(0.875)).toBe("87.5%");
    expect(formatDateTime("2026-12-14T08:15:00.000Z")).toBe("2026-12-14 08:15 UTC");
    expect(formatDateTime(null)).toBe("—");
  });

  it("renders Reading Room brand marks, accessible SVG charts, and LoginGate markup cleanly", () => {
    const emptyLight = renderToStaticMarkup(
      <EmptyState theme="light" title="Quiet room" body="No records yet." />,
    );
    expect(emptyLight).toContain("/brand/librarian-mark-light.svg");
    expect(emptyLight).toContain("Quiet room");

    const emptyDark = renderToStaticMarkup(
      <EmptyState theme="dark" title="Quiet room" body="No records yet." />,
    );
    expect(emptyDark).toContain("/brand/librarian-mark-teal.svg");

    const monthlyHtml = renderToStaticMarkup(
      <MonthlyTrendChart
        data={[
          {
            month: "2026-12",
            calls: 25,
            total_tokens: 300_000,
            cache_hit_rate: 0.85,
            cost_usd: 1.2,
            cache_savings_usd: 2.5,
          },
        ]}
        selectedMonth="2026-12"
        onSelectMonth={() => {}}
      />,
    );
    expect(monthlyHtml).toContain('role="img"');
    expect(monthlyHtml).toContain("Selected month (2026-12)");

    const dailyHtml = renderToStaticMarkup(
      <DailyStackedChart
        data={[
          {
            day: "2026-12-14",
            calls: 5,
            input_uncached: 20_000,
            cache_read: 80_000,
            cache_write: 5_000,
            output: 3_000,
            reasoning: 1_000,
            total_tokens: 109_000,
            cache_hit_rate: 0.76,
            cost_usd: 0.25,
            cache_savings_usd: 0.6,
          },
        ]}
      />,
    );
    expect(dailyHtml).toContain("Cache hit");
    expect(dailyHtml).toContain("Output + reasoning");

    const dummyApi = createLibrarianApiClient();
    const loginHtml = renderToStaticMarkup(
      <LoginGate api={dummyApi} theme="light" onAuthenticated={() => {}} />,
    );
    expect(loginHtml).toContain("Enter Reading Room");
    expect(loginHtml).toContain("admin-token");
    expect(loginHtml).not.toContain("config.json");
  });
});
