#!/usr/bin/env node
// Regenerates the Reading Room v2 screenshots under `apps/docs/src/assets/screenshots/v2/`
// against a real built `@the-librarian/server-node` + `@the-librarian/web` instance
// seeded with realistic synthetic multi-harness transcripts and token analytics.
//
// Legacy v1 screenshots at `apps/docs/src/assets/screenshots/*.png` are intentionally
// left untouched so archived `/v1/` documentation pages remain accurate.

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const BUILT_WEB_DIR = path.join(REPO_ROOT, "packages", "web", "dist-app");
const BUILT_SERVER_ENTRY = path.join(REPO_ROOT, "packages", "server-node", "dist", "index.js");
const OUT_DIR = path.join(REPO_ROOT, "apps", "docs", "src", "assets", "screenshots", "v2");

if (!fs.existsSync(path.join(BUILT_WEB_DIR, "index.html")) || !fs.existsSync(BUILT_SERVER_ENTRY)) {
  console.error(
    "docs:screenshots — run `pnpm build` first so packages/web/dist-app and packages/server-node/dist exist.",
  );
  process.exit(1);
}

const { startLibrarianServer } = await import(BUILT_SERVER_ENTRY);
const req = createRequire(path.join(REPO_ROOT, "packages", "web", "package.json"));
const { chromium } = req("@playwright/test");

async function seedDemoData(baseUrl, adminToken, db) {
  const headers = {
    authorization: `Bearer ${adminToken}`,
    "content-type": "application/json",
  };

  const now = new Date();
  const ym = (monthsAgo, day) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, day, 10, 15));
    return d.toISOString();
  };

  const sessions = [
    {
      conv_id: "demo-claude-sql-guard",
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(0, 11),
          text: "Audit the read-only SQL guard and verify EXPLAIN QUERY PLAN rejects full scans on turns.",
        },
        {
          seq: 2,
          role: "tool",
          ts: ym(0, 11),
          tool_name: "bash",
          tool_ok: false,
          text: "bash(pnpm --filter @the-librarian/core test) -> error (exit 1)\nAssertionError: expected query_sessions to reject unindexed SCAN turns with UNINDEXED_SCAN",
        },
        {
          seq: 3,
          role: "assistant",
          ts: ym(0, 11),
          text: "Tightened the EXPLAIN QUERY PLAN check to reject any SCAN turns without USING INDEX or USING INTEGER PRIMARY KEY, and added adversarial SQLite + workerd tests.",
        },
        {
          seq: 4,
          role: "tool",
          ts: ym(0, 11),
          tool_name: "bash",
          tool_ok: true,
          text: "bash(pnpm --filter @the-librarian/core test) -> ok (28 passed)",
        },
      ],
      usage: [
        {
          id: "u-demo-1",
          ts: ym(0, 11),
          model: "anthropic/claude-opus-4-6",
          input_uncached: 18_400,
          cache_read: 412_000,
          cache_write: 34_000,
          output: 6_850,
        },
      ],
    },
    {
      conv_id: "demo-pi-marvin-router",
      harness: "pi",
      project: "the-librarian",
      machine: "marvin",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(0, 10),
          text: "Benchmark qwen3.8-flash-next via llama-swap for bounded 2K-token session titling.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: ym(0, 10),
          text: "Median latency is 420ms with 120-token output cap; JSON title + two-line summary parses cleanly across 50 sampled sessions.",
        },
      ],
      usage: [
        {
          id: "u-demo-2",
          ts: ym(0, 10),
          model: "llama-swap/qwen3.8-flash-next",
          input_uncached: 9_200,
          cache_read: 128_000,
          output: 3_100,
        },
      ],
    },
    {
      conv_id: "demo-codex-tailscale-pair",
      harness: "codex",
      project: "the-librarian",
      machine: "laptop",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(0, 9),
          text: "Implement single-use 10-minute Tailscale pairing codes with least-privilege member tokens.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: ym(0, 9),
          text: "Added SHA-256 hashed device tokens in 0600 config.json and rate-limited /api/pairing/exchange.",
        },
      ],
      usage: [
        {
          id: "u-demo-3",
          ts: ym(0, 9),
          model: "openai/gpt-5.3-codex",
          input_uncached: 24_500,
          cache_read: 290_000,
          output: 8_400,
        },
      ],
    },
    {
      conv_id: "demo-hermes-capture",
      harness: "hermes",
      project: "the-archivist",
      machine: "workstation",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(0, 7),
          text: "Verify client-side redaction strips bearer tokens before transcript upload in Hermes.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: ym(0, 7),
          text: "Wire-level pytest confirmed zero prose or session IDs leave the client when private mode is enabled.",
        },
      ],
      usage: [
        {
          id: "u-demo-4",
          ts: ym(0, 7),
          model: "anthropic/claude-sonnet-4-6",
          input_uncached: 14_200,
          cache_read: 185_000,
          cache_write: 19_000,
          output: 4_900,
        },
      ],
    },
    {
      conv_id: "demo-opencode-prior-month",
      harness: "opencode",
      project: "the-archivist",
      machine: "laptop",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(1, 14),
          text: "Compare Cloudflare Workers native send_email against external SMTP for magic-link delivery.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: ym(1, 14),
          text: "Confirmed native send_email binding avoids any third-party vendor dependency and matches existing production setup.",
        },
      ],
      usage: [
        {
          id: "u-demo-5",
          ts: ym(1, 14),
          model: "anthropic/claude-sonnet-4-6",
          input_uncached: 21_000,
          cache_read: 310_000,
          cache_write: 26_000,
          output: 7_200,
        },
      ],
    },
    {
      conv_id: "demo-claude-two-months-ago",
      harness: "claude",
      project: "the-librarian",
      machine: "workstation",
      ended: true,
      turns: [
        {
          seq: 1,
          role: "user",
          ts: ym(2, 18),
          text: "Draft initial v2.0 SQLite FTS5 schema and lossless transcript storage architecture.",
        },
        {
          seq: 2,
          role: "assistant",
          ts: ym(2, 18),
          text: "Finalised single-schema design shared between Node 24 node:sqlite and Cloudflare Durable Object SQLite.",
        },
      ],
      usage: [
        {
          id: "u-demo-6",
          ts: ym(2, 18),
          model: "anthropic/claude-opus-4-6",
          input_uncached: 32_000,
          cache_read: 520_000,
          cache_write: 41_000,
          output: 11_400,
        },
      ],
    },
  ];

  for (const s of sessions) {
    const res = await fetch(`${baseUrl}/transcript`, {
      method: "POST",
      headers,
      body: JSON.stringify(s),
    });
    if (!res.ok) {
      throw new Error(`Failed to seed ${s.conv_id}: HTTP ${res.status}`);
    }
  }

  // Give the primary session a crisp human title so L2 looks authentic.
  db.exec(`UPDATE sessions SET title = ?, summary = ? WHERE id = ?`, [
    "Harden read-only SQL guard & EXPLAIN checks",
    "Tightened AST + EXPLAIN QUERY PLAN validation to block unindexed full turns scans across Node 24 and workerd.",
    "demo-claude-sql-guard",
  ]);

  // Trigger a representative mix of MCP tool calls for the Tool Usage dashboard.
  const mcpCalls = [
    {
      harness: "claude",
      model: "opus-4.6",
      name: "search_sessions",
      args: { query: "SQL guard" },
    },
    {
      harness: "claude",
      model: "opus-4.6",
      name: "read_session",
      args: { reads: [{ session_id: "demo-claude-sql-guard", mode: "resume" }] },
    },
    {
      harness: "codex",
      model: "gpt-5.3-codex",
      name: "list_sessions",
      args: { limit: 10 },
    },
    {
      harness: "pi",
      model: "qwen3.8-flash-next",
      name: "search_sessions",
      args: { query: "Tailscale" },
    },
    {
      harness: "claude",
      model: "opus-4.6",
      name: "query_sessions",
      args: {
        sql: "SELECT id, harness, turn_count FROM sessions ORDER BY started_at DESC LIMIT 5",
      },
    },
  ];

  for (let i = 0; i < mcpCalls.length; i++) {
    const call = mcpCalls[i];
    const mcpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...headers,
        accept: "application/json, text/event-stream",
        "x-librarian-harness": call.harness,
        "x-librarian-model": call.model,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/call",
        params: { name: call.name, arguments: call.args },
      }),
    });
    if (!mcpRes.ok) {
      throw new Error(`Failed to seed MCP call ${call.name}: HTTP ${mcpRes.status}`);
    }
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "librarian-screenshots-"));
  let server;
  let browser;
  try {
    server = await startLibrarianServer({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      staticDir: BUILT_WEB_DIR,
      maintenanceIntervalMs: 0,
    });
    const adminToken = server.configStore.getConfig().adminToken;
    await seedDemoData(server.url, adminToken, server.sqlite.db);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: "light",
    });
    const page = await context.newPage();

    await page.goto(server.url);
    await page.getByLabel(/access token/i).fill(adminToken);
    await page.getByRole("button", { name: /enter reading room/i }).click();
    await page.getByRole("button", { name: /Harden read-only SQL guard/i }).click();
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => globalThis.document.fonts.ready);

    // 1. Sessions (Manuscript light)
    await page.screenshot({
      path: path.join(OUT_DIR, "sessions-light.png"),
      animations: "disabled",
    });
    console.log("Captured v2/sessions-light.png");

    // 2. Sessions (Scriptorium dark)
    await page.getByRole("button", { name: /switch to scriptorium dark theme/i }).click();
    await page.locator('html[data-theme="dark"]').waitFor();
    await page.screenshot({
      path: path.join(OUT_DIR, "sessions-dark.png"),
      animations: "disabled",
    });
    console.log("Captured v2/sessions-dark.png");

    // Back to Manuscript light for the remaining reference views.
    await page.getByRole("button", { name: /switch to manuscript light theme/i }).click();
    await page.locator('html:not([data-theme="dark"])').waitFor();

    // 3. Usage & Spend
    await page.getByRole("button", { name: /usage & spend/i }).click();
    await page.getByText(/platform breakdown/i).waitFor();
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: path.join(OUT_DIR, "usage-light.png"), animations: "disabled" });
    console.log("Captured v2/usage-light.png");

    // 4. Tool Usage & Search Quality
    await page.getByRole("button", { name: /tool usage/i }).click();
    await page.getByText(/sql escape-hatch rate/i).waitFor();
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: path.join(OUT_DIR, "tools-light.png"), animations: "disabled" });
    console.log("Captured v2/tools-light.png");

    // 5. Settings & Connect
    await page.getByRole("button", { name: /settings & connect/i }).click();
    await page.getByRole("heading", { name: /global primer/i }).waitFor();
    await page.waitForLoadState("networkidle");
    await page.screenshot({
      path: path.join(OUT_DIR, "settings-light.png"),
      animations: "disabled",
    });
    console.log("Captured v2/settings-light.png");
  } finally {
    await browser?.close();
    await server?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

await main();
