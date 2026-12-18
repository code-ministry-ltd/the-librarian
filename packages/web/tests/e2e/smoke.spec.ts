import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { startLibrarianServer, type RunningLibrarianServer } from "@the-librarian/server-node";

const WCAG_AA_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];
const BUILT_WEB_DIR = path.resolve(import.meta.dirname, "../../dist-app");

let server: RunningLibrarianServer;
let dataDir: string;

async function assertWcagAa(page: Page, label: string): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const results = await new AxeBuilder({ page }).withTags(WCAG_AA_TAGS).analyze();
  const violations = results.violations.map((v) => ({
    id: v.id,
    impact: v.impact,
    help: v.help,
    nodes: v.nodes.map((n) => n.target),
  }));
  expect(violations, `WCAG 2.1 AA violations on ${label}`).toEqual([]);
}

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(BUILT_WEB_DIR, "index.html"))) {
    throw new Error(
      `Built SPA missing at ${BUILT_WEB_DIR}. Run \`pnpm --filter @the-librarian/web build\` first.`,
    );
  }
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-web-smoke-"));
  server = await startLibrarianServer({
    dataDir,
    host: "127.0.0.1",
    port: 0,
    staticDir: BUILT_WEB_DIR,
    maintenanceIntervalMs: 0,
  });

  const adminToken = server.configStore.getConfig().adminToken;
  const authHeaders = {
    authorization: `Bearer ${adminToken}`,
    "content-type": "application/json",
  };

  // Seed 2 realistic sessions across 2 harnesses + 1 failed tool turn + token usage.
  const ingestRes1 = await fetch(`${server.url}/transcript`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      conv_id: "smoke-claude-1",
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: "2026-12-10T09:00:00.000Z",
          text: "Diagnose SQLite read-only connection backup behavior.",
        },
        {
          seq: 2,
          role: "tool",
          ts: "2026-12-10T09:00:30.000Z",
          tool_name: "bash",
          tool_ok: false,
          text: "bash(pnpm test) -> error (exit 1)\nAssertionError: expected read-only handle",
        },
        {
          seq: 3,
          role: "assistant",
          ts: "2026-12-10T09:01:00.000Z",
          text: "Switched queryReadOnly to an OS-level readOnly node:sqlite handle.",
        },
      ],
      usage: [
        {
          id: "u-smoke-1",
          ts: "2026-12-10T09:01:00.000Z",
          model: "anthropic/claude-opus-4-6",
          input_uncached: 4200,
          cache_read: 95000,
          cache_write: 12000,
          output: 2100,
        },
      ],
    }),
  });
  expect(ingestRes1.status).toBe(200);

  const ingestRes2 = await fetch(`${server.url}/transcript`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      conv_id: "smoke-pi-2",
      harness: "pi",
      project: "the-archivist",
      machine: "laptop",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: "2026-12-11T14:00:00.000Z",
          text: "Verify llama-swap local model routing on Marvin.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: "2026-12-11T14:00:25.000Z",
          text: "Verified qwen3.8-flash-next responds with expected latency.",
        },
      ],
      usage: [
        {
          id: "u-smoke-2",
          ts: "2026-12-11T14:00:25.000Z",
          model: "llama-swap/qwen3.8-flash-next",
          input_uncached: 1800,
          cache_read: 22000,
          output: 650,
        },
      ],
    }),
  });
  expect(ingestRes2.status).toBe(200);

  // Trigger one live MCP tool call so Tool Usage & Search Quality has telemetry.
  const mcpRes = await fetch(`${server.url}/mcp`, {
    method: "POST",
    headers: {
      ...authHeaders,
      accept: "application/json, text/event-stream",
      "x-librarian-harness": "claude",
      "x-librarian-model": "opus-4.6",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "search_sessions", arguments: { query: "SQLite" } },
    }),
  });
  expect(mcpRes.status).toBe(200);
});

test.afterAll(async () => {
  await server?.close();
  if (dataDir) {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("primary self-hosted flow in Manuscript light theme: sign-in, all 4 tabs, zero external requests, WCAG 2.1 AA", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];
  const serverOrigin = new URL(server.url).origin;

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("request", (req) => {
    const reqUrl = req.url();
    if (reqUrl.startsWith("http://") || reqUrl.startsWith("https://")) {
      if (new URL(reqUrl).origin !== serverOrigin) externalRequests.push(reqUrl);
    }
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(server.url);
  await expect(page.getByRole("heading", { name: /the librarian/i })).toBeVisible();
  await assertWcagAa(page, "LoginGate (light)");

  // Sign in using real browser HttpOnly cookie auth.
  await page.getByLabel(/access token/i).fill(server.configStore.getConfig().adminToken);
  await page.getByRole("button", { name: /enter reading room/i }).click();

  // Sessions & L2 inspector.
  await expect(page.getByText(/Diagnose SQLite read-only/i)).toBeVisible();
  await page.getByRole("button", { name: /Diagnose SQLite read-only/i }).click();
  await expect(page.getByText(/AssertionError: expected read-only handle/i)).toBeVisible();
  await expect(page.getByRole("link", { name: "Help", exact: true })).toHaveAttribute(
    "href",
    "https://librarian-docs.codeministry.net/guides/dashboard/#sessions--search",
  );
  await assertWcagAa(page, "Sessions (light)");

  // Usage & Spend.
  await page.getByRole("button", { name: /usage & spend/i }).click();
  await expect(page.getByText(/platform breakdown/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /claude/i })).toBeVisible();
  await expect(page.getByRole("link", { name: "Help", exact: true })).toHaveAttribute(
    "href",
    "https://librarian-docs.codeministry.net/guides/dashboard/#token--cost-analytics",
  );
  await assertWcagAa(page, "Usage & Spend (light)");

  // Tool Usage & Search Quality.
  await page.getByRole("button", { name: /tool usage/i }).click();
  await expect(page.getByText(/sql escape-hatch rate/i)).toBeVisible();
  await expect(page.getByRole("cell", { name: "search_sessions" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Help", exact: true })).toHaveAttribute(
    "href",
    "https://librarian-docs.codeministry.net/guides/dashboard/#tool-usage--search-quality",
  );
  await assertWcagAa(page, "Tool Usage (light)");

  // Settings & Connect.
  await page.getByRole("button", { name: /settings & connect/i }).click();
  await expect(page.getByRole("heading", { name: /global primer/i })).toBeVisible();
  await expect(page.getByRole("link", { name: "Help", exact: true })).toHaveAttribute(
    "href",
    "https://librarian-docs.codeministry.net/guides/dashboard/#settings--connect",
  );
  await assertWcagAa(page, "Settings & Connect (light)");

  expect(externalRequests, "SPA must make zero external network requests").toEqual([]);
  // Allow only the single expected pre-login `GET /api/auth/me` 401 probe.
  const unexpectedConsoleErrors = consoleErrors.filter(
    (msg) => !msg.includes("status of 401 (Unauthorized)"),
  );
  expect(unexpectedConsoleErrors, "No unexpected console errors expected").toEqual([]);
  expect(pageErrors, "No uncaught page errors expected").toEqual([]);
});

test("Scriptorium dark theme toggles, persists across reload, and meets WCAG 2.1 AA", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(server.url);
  await page.getByLabel(/access token/i).fill(server.configStore.getConfig().adminToken);
  await page.getByRole("button", { name: /enter reading room/i }).click();
  await expect(page.getByText(/Diagnose SQLite read-only/i)).toBeVisible();

  await page.getByRole("button", { name: /switch to scriptorium dark theme/i }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "dark");

  // Reload to verify persisted theme + real HttpOnly cookie session both survive reload!
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByText(/Diagnose SQLite read-only/i)).toBeVisible();
  await page.getByRole("button", { name: /Diagnose SQLite read-only/i }).click();
  await assertWcagAa(page, "Sessions (dark)");

  await page.getByRole("button", { name: /usage & spend/i }).click();
  await expect(page.getByText(/platform breakdown/i)).toBeVisible();
  await assertWcagAa(page, "Usage & Spend (dark)");

  await page.getByRole("button", { name: /tool usage/i }).click();
  await expect(page.getByText(/sql escape-hatch rate/i)).toBeVisible();
  await assertWcagAa(page, "Tool Usage (dark)");

  await page.getByRole("button", { name: /settings & connect/i }).click();
  await expect(page.getByRole("heading", { name: /global primer/i })).toBeVisible();
  await assertWcagAa(page, "Settings & Connect (dark)");
});
