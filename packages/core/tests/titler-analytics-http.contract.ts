import { expect } from "vitest";
import {
  getMcpAnalytics,
  getUsageAnalytics,
  readPricingOverrides,
  writePricingOverrides,
} from "../src/analytics.js";
import { migrate, LATEST_SCHEMA_VERSION } from "../src/db/migrate.js";
import type { SqlDb } from "../src/db/types.js";
import { createLibrarianApp, MAX_TRANSCRIPT_BODY_BYTES } from "../src/http-app.js";
import { MAX_JSON_BODY_BYTES } from "../src/http-body.js";
import { deleteSession, ingestTranscriptDelta } from "../src/ingest.js";
import { createCoreToolRegistry, MCP_PROTOCOL_VERSION } from "../src/mcp-server.js";
import { DEFAULT_PRIMER } from "../src/primer.js";
import { HourlyRowsReadBudget } from "../src/sql-guard.js";
import {
  buildSessionSkeleton,
  parseTitlerResponse,
  TITLER_MAX_OUTPUT_TOKENS,
  TITLER_MAX_SKELETON_CHARS,
  TITLER_MAX_SUMMARY_CHARS,
  TITLER_MAX_TITLE_CHARS,
  titleSession,
  type LlmClient,
} from "../src/titler.js";

/**
 * Shared real-SQLite + real Hono `app.fetch()` contract for:
 * - Bounded session titler (`buildSessionSkeleton`, `parseTitlerResponse`, `titleSession`)
 * - Fast analytics over `usage_daily` & `mcp_events`
 * - Streamable HTTP MCP handler + pluggable `ToolRegistry`
 * - Hono HTTP router with `AuthContext` seam (`/healthz`, `/primer.md`, `/mcp`, `/transcript`, `/api/*`).
 *
 * Executed on BOTH Node (`node:sqlite` with `readOnly: true`) and Cloudflare `workerd` DO SQLite.
 */
export async function runTitlerAnalyticsHttpContract(createDb: () => SqlDb): Promise<void> {
  const db = createDb();
  migrate(db);

  // -------------------------------------------------------------------------
  // 1. Bounded session titler (<=8,000-char skeleton + 120-token LLM + zero-AI fallback)
  // -------------------------------------------------------------------------
  const hugeTurns = [
    {
      seq: 1,
      role: "user" as const,
      ts: "2026-12-10T09:00:00.000Z",
      text: `Opening goal: migrate auth to magic links. ${"a".repeat(2000)}`,
    },
    {
      seq: 2,
      role: "assistant" as const,
      ts: "2026-12-10T09:01:00.000Z",
      text: `Initial plan drafted. ${"b".repeat(2000)}`,
    },
    {
      seq: 3,
      role: "tool" as const,
      ts: "2026-12-10T09:02:00.000Z",
      text: "read_file(/repo/src/auth.ts, 120 lines) -> ok",
      tool_name: "read_file",
      tool_ok: true,
    },
    ...Array.from({ length: 24 }, (_, idx) => ({
      seq: 4 + idx,
      role: "user" as const,
      ts: `2026-12-10T09:${String(3 + idx).padStart(2, "0")}:00.000Z`,
      text: `Middle iteration ${idx + 1}: refine passkey verification ${"m".repeat(400)}`,
    })),
    {
      seq: 28,
      role: "assistant" as const,
      ts: "2026-12-10T09:40:00.000Z",
      text: `Final verification: all passkey and magic-link tests pass. ${"z".repeat(2000)}`,
    },
  ];

  ingestTranscriptDelta(db, {
    conv_id: "sess-huge",
    harness: "claude",
    project: "the-librarian-cloud",
    machine: "workstation",
    turns: hugeTurns,
    ended: true,
  });

  const skeleton = buildSessionSkeleton(db, "sess-huge");
  expect(skeleton).not.toBeNull();
  expect(skeleton!.length).toBeLessThanOrEqual(TITLER_MAX_SKELETON_CHARS);
  // Preserves markdown structure & newlines in metadata block.
  expect(skeleton).toContain("# Session Metadata\nharness=claude project=the-librarian-cloud");
  expect(skeleton).toContain("\ntouched: read_file(/repo/src/auth.ts");
  expect(skeleton).toContain("Opening goal: migrate auth to magic links.");
  expect(skeleton).toContain("Final verification: all passkey and magic-link tests pass.");
  expect(buildSessionSkeleton(db, "does-not-exist")).toBeNull();
  expect(await titleSession(db, "does-not-exist", { llmClient: null })).toBeNull();

  // Parse fenced JSON + clamp oversized title/summary.
  const parsedFence = parseTitlerResponse(
    `\`\`\`json\n{"title": "${"T".repeat(120)}", "summary": "${"S".repeat(320)}"}\n\`\`\``,
  );
  expect(parsedFence?.title.length).toBeLessThanOrEqual(TITLER_MAX_TITLE_CHARS);
  expect(parsedFence?.summary.length).toBeLessThanOrEqual(TITLER_MAX_SUMMARY_CHARS);
  expect(parseTitlerResponse("not valid json")).toBeNull();

  // Zero-AI fallback returns first_prompt without calling any LLM.
  const zeroAi = await titleSession(db, "sess-huge", {
    llmClient: null,
    nowIso: "2026-12-10T10:00:00.000Z",
  });
  expect(zeroAi?.source).toBe("fallback");
  expect(zeroAi?.title).toContain("Opening goal: migrate auth");
  expect(zeroAi?.summary).toBeNull();

  // Single bounded LLM call (maxTokens === 120, prompt <= 8,000 chars) persists title + summary.
  const capturedCalls: { maxTokens: number; promptLen: number }[] = [];
  const fakeLlm: LlmClient = {
    async complete(req) {
      capturedCalls.push({ maxTokens: req.maxTokens, promptLen: req.prompt.length });
      return {
        text: JSON.stringify({
          title: "Migrate Cloud auth to magic links & passkeys",
          summary:
            "Replaced Google OAuth with Cloudflare native email magic links and WebAuthn passkeys. All auth tests pass.",
        }),
      };
    },
  };

  const titled = await titleSession(db, "sess-huge", {
    llmClient: fakeLlm,
    nowIso: "2026-12-10T10:05:00.000Z",
  });
  expect(capturedCalls).toHaveLength(1);
  expect(capturedCalls[0]?.maxTokens).toBe(TITLER_MAX_OUTPUT_TOKENS);
  expect(capturedCalls[0]?.promptLen).toBeLessThanOrEqual(TITLER_MAX_SKELETON_CHARS);
  expect(titled?.source).toBe("llm");
  expect(titled?.title).toBe("Migrate Cloud auth to magic links & passkeys");
  expect(titled?.summary).toContain("WebAuthn passkeys");

  // Verify title, summary, and settled_at were actually persisted in SQLite.
  const persisted = db.queryReadOnly<{
    title: string | null;
    summary: string | null;
    settled_at: string | null;
  }>(`SELECT title, summary, settled_at FROM sessions WHERE id = ?`, ["sess-huge"]).rows[0];
  expect(persisted?.title).toBe("Migrate Cloud auth to magic links & passkeys");
  expect(persisted?.summary).toContain("WebAuthn passkeys");
  expect(persisted?.settled_at).toBe("2026-12-10T10:00:00.000Z");

  // Throwing or malformed LLM degrades gracefully to fallback without crashing.
  const brokenLlm: LlmClient = {
    async complete() {
      throw new Error("provider down");
    },
  };
  const graceful = await titleSession(db, "sess-huge", { llmClient: brokenLlm });
  expect(graceful?.source).toBe("fallback");

  const malformedLlm: LlmClient = {
    async complete() {
      return { text: "sorry, I cannot output JSON right now" };
    },
  };
  const gracefulMalformed = await titleSession(db, "sess-huge", { llmClient: malformedLlm });
  expect(gracefulMalformed?.source).toBe("fallback");

  // -------------------------------------------------------------------------
  // 2. Shared Hono HTTP router + AuthContext seam + Streamable HTTP MCP + Pluggable ToolRegistry
  // -------------------------------------------------------------------------
  const registry = createCoreToolRegistry(db);
  // Prove Cloud/extensions can plug in an extra tool cleanly without forking core.
  registry.register({
    definition: {
      name: "cloud_ping",
      description: "Test extension tool.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    handler: () => ({ pong: true }),
  });

  registry.register({
    definition: {
      name: "cloud_boom",
      description: "Throws an unexpected error to prove stack traces never leak.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    handler: () => {
      throw new Error("INTERNAL_DB_SECRET_LEAK_CHECK");
    },
  });

  const ownerToken = ["tok", "_owner_", "secret99"].join("");
  const memberToken = ["tok", "_member_", "bob42"].join("");
  const app = createLibrarianApp({
    db,
    toolRegistry: registry,
    llmClient: fakeLlm,
    extendApp(extra) {
      extra.get("/api/ext-ping", (c) => c.json({ ok: true, member: c.get("auth").memberId }));
    },
    authenticate(req) {
      const hdr = req.headers.get("authorization");
      if (hdr === `Bearer ${ownerToken}`) {
        return {
          authenticated: true,
          memberId: "alice",
          harness: req.headers.get("x-librarian-harness") ?? "claude",
          model: req.headers.get("x-librarian-model") ?? "opus-4.6",
          allowPrivateMode: true,
          role: "owner",
        };
      }
      if (hdr === `Bearer ${memberToken}`) {
        return {
          authenticated: true,
          memberId: "bob",
          harness: "codex",
          model: "gpt-5.4",
          allowPrivateMode: true,
          role: "member",
        };
      }
      return null;
    },
  });

  const authedHeaders = {
    authorization: `Bearer ${ownerToken}`,
    "content-type": "application/json",
    "x-librarian-harness": "claude",
    "x-librarian-model": "opus-4.6",
  };
  const memberHeaders = {
    authorization: `Bearer ${memberToken}`,
    "content-type": "application/json",
  };

  // Public `GET /healthz` works without auth; non-GET `/healthz` still requires auth.
  const healthRes = await app.fetch(new Request("http://librarian.local/healthz"));
  expect(healthRes.status).toBe(200);
  expect(await healthRes.json()).toMatchObject({ ok: true, schema_version: LATEST_SCHEMA_VERSION });
  const healthPost = await app.fetch(
    new Request("http://librarian.local/healthz", { method: "POST" }),
  );
  expect(healthPost.status).toBe(401);

  // `GET /shelf/policy` requires auth and reports the caller's private-mode policy.
  expect((await app.fetch(new Request("http://librarian.local/shelf/policy"))).status).toBe(401);
  const policyRes = await app.fetch(
    new Request("http://librarian.local/shelf/policy", { headers: authedHeaders }),
  );
  expect(await policyRes.json()).toEqual({
    shelf: { kind: "personal", name: null },
    allow_private_mode: true,
  });
  const strictApp = createLibrarianApp({
    db,
    authenticate: () => ({
      authenticated: true,
      memberId: "carol",
      role: "member",
      allowPrivateMode: false,
    }),
  });
  const strictPolicy = await strictApp.fetch(new Request("http://librarian.local/shelf/policy"));
  expect(await strictPolicy.json()).toMatchObject({ allow_private_mode: false });

  // `extendApp` mounts custom routes inside the auth middleware.
  expect((await app.fetch(new Request("http://librarian.local/api/ext-ping"))).status).toBe(401);
  const extOk = await app.fetch(
    new Request("http://librarian.local/api/ext-ping", { headers: authedHeaders }),
  );
  expect(extOk.status).toBe(200);
  expect(await extOk.json()).toEqual({ ok: true, member: "alice" });

  // Protected routes return 401 without auth.
  for (const [method, path] of [
    ["GET", "/primer.md"],
    ["POST", "/mcp"],
    ["POST", "/transcript"],
    ["GET", "/api/sessions"],
    ["GET", "/api/analytics/usage"],
  ] as const) {
    const unauth = await app.fetch(new Request(`http://librarian.local${path}`, { method }));
    expect(unauth.status).toBe(401);
  }

  // `PUT /api/primer`, `GET /api/primer`, `GET /primer.md` + 2048-byte limit & RBAC enforcement.
  const putPrimerOk = await app.fetch(
    new Request("http://librarian.local/api/primer", {
      method: "PUT",
      headers: authedHeaders,
      body: JSON.stringify({ addendum: "Always prefer pnpm over npm." }),
    }),
  );
  expect(putPrimerOk.status).toBe(200);
  const putPrimerJson = (await putPrimerOk.json()) as {
    addendum: string;
    total_bytes: number;
    max_bytes: number;
    composed: string;
  };
  expect(putPrimerJson.addendum).toBe("Always prefer pnpm over npm.");
  expect(putPrimerJson.total_bytes).toBeGreaterThan(0);
  expect(putPrimerJson.total_bytes).toBeLessThanOrEqual(putPrimerJson.max_bytes);
  expect(putPrimerJson.composed).toContain("Always prefer pnpm over npm.");

  const getPrimerRes = await app.fetch(
    new Request("http://librarian.local/api/primer", { headers: authedHeaders }),
  );
  expect(getPrimerRes.status).toBe(200);
  expect(await getPrimerRes.json()).toEqual(putPrimerJson);

  const primerMd = await app.fetch(
    new Request("http://librarian.local/primer.md", { headers: authedHeaders }),
  );
  expect(primerMd.status).toBe(200);
  const primerBody = await primerMd.text();
  expect(primerBody).toContain(DEFAULT_PRIMER.slice(0, 40));
  expect(primerBody).toContain("Always prefer pnpm over npm.");

  const putPrimerTooBig = await app.fetch(
    new Request("http://librarian.local/api/primer", {
      method: "PUT",
      headers: authedHeaders,
      body: JSON.stringify({ addendum: "x".repeat(2049) }),
    }),
  );
  expect(putPrimerTooBig.status).toBe(400);

  // RBAC: `role: "member"` cannot mutate shelf-wide primer, pricing, or settings.
  for (const [path, payload] of [
    ["/api/primer", { addendum: "hacked" }],
    ["/api/pricing", { overrides: {} }],
    ["/api/settings", { summaries_enabled: true }],
  ] as const) {
    const memberMut = await app.fetch(
      new Request(`http://librarian.local${path}`, {
        method: "PUT",
        headers: memberHeaders,
        body: JSON.stringify(payload),
      }),
    );
    expect(memberMut.status).toBe(403);
    expect(await memberMut.json()).toMatchObject({ error: "FORBIDDEN" });
  }

  // Bounded JSON body enforcement (64 KiB on settings/MCP, 2 MiB on transcript).
  const oversizedSettings = await app.fetch(
    new Request("http://librarian.local/api/settings", {
      method: "PUT",
      headers: authedHeaders,
      body: " ".repeat(MAX_JSON_BODY_BYTES + 16),
    }),
  );
  expect(oversizedSettings.status).toBe(413);

  const oversizedTranscript = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: " ".repeat(MAX_TRANSCRIPT_BODY_BYTES + 16),
    }),
  );
  expect(oversizedTranscript.status).toBe(413);

  const invalidJsonTranscript = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: "{not-json",
    }),
  );
  expect(invalidJsonTranscript.status).toBe(400);
  expect(await invalidJsonTranscript.json()).toMatchObject({ error: "INVALID_JSON" });

  // A segmented import never publishes a prefix, crosses owners, or overwrites intervening live writes.
  const send = (payload: unknown, headers: Record<string, string> = authedHeaders) =>
    app.fetch(
      new Request("http://librarian.local/transcript", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      }),
    );
  const base = { conv_id: "race", harness: "codex", ended: true };
  const raceText = "shared🌻boundary";
  const json = JSON.stringify({
    ...base,
    source: "import",
    turns: [{ seq: 1, role: "user", text: raceText, ts: "2026-09-12" }],
  });
  const cut = json.indexOf("🌻") + 1;
  const envelope = { session: "race", snapshot: "replace", total: 2, upload: crypto.randomUUID() };
  const firstPart = { ...envelope, index: 0, chunk: json.slice(0, cut) };
  const lastPart = { ...envelope, index: 1, chunk: json.slice(cut) };
  const raceRows = () => db.exec("SELECT text FROM turns WHERE session_id='race'").rows;
  expect(await (await send(firstPart)).json()).toEqual({ pending: true });
  expect(raceRows()).toHaveLength(0);
  expect((await send(lastPart, memberHeaders)).status).toBe(400);
  expect(
    (await send({ ...base, turns: [{ seq: 1, role: "user", text: "newer", ts: "2026-09-11" }] }))
      .status,
  ).toBe(200);
  expect(await (await send(lastPart)).json()).toMatchObject({ error: "STALE_SNAPSHOT" });
  expect(raceRows()).toEqual([{ text: "newer" }]);
  const live = { session: "race", upload: crypto.randomUUID(), total: 2 };
  const liveJson = JSON.stringify({
    ...base,
    turns: [{ seq: 2, role: "assistant", text: "old continuation" }],
  });
  expect((await send({ ...live, index: 0, chunk: liveJson.slice(0, 10) })).status).toBe(200);
  const retry = crypto.randomUUID();
  expect((await send({ ...firstPart, upload: retry })).status).toBe(200);
  expect((await send({ ...lastPart, upload: retry })).status).toBe(200);
  expect(await (await send({ ...live, index: 1, chunk: liveJson.slice(10) })).json()).toMatchObject(
    { error: "STALE_SNAPSHOT" },
  );
  expect(raceRows()).toEqual([{ text: raceText }]);
  deleteSession(db, "race");

  // `POST /transcript` ingests hosted Claude + local Pi + anonymous private usage across 2 months.
  const ingest1 = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify({
        conv_id: "http-claude-1",
        harness: "claude",
        project: "the-librarian",
        machine: "workstation",
        turns: [
          {
            seq: 1,
            role: "user",
            ts: "2026-12-13T10:00:00.000Z",
            text: "Debug Cloudflare DO analytics",
          },
          {
            seq: 2,
            role: "assistant",
            ts: "2026-12-13T10:01:00.000Z",
            text: "Usage daily rollups are active.",
          },
        ],
        usage: [
          {
            id: "http-u-1",
            ts: "2026-12-13T10:01:00.000Z",
            model: "anthropic/claude-opus-4-6-20260901",
            input_uncached: 100_000,
            cache_read: 900_000,
            cache_write: 50_000,
            output: 20_000,
          },
        ],
      }),
    }),
  );
  expect(ingest1.status).toBe(200);

  const ingestPi = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify({
        conv_id: "http-pi-1",
        harness: "pi",
        project: "the-librarian",
        machine: "marvin",
        turns: [
          { seq: 1, role: "user", ts: "2026-12-13T11:00:00.000Z", text: "Run local qwen summary" },
        ],
        usage: [
          {
            id: "http-u-2",
            ts: "2026-12-13T11:00:05.000Z",
            model: "llama-swap/qwen3.8-flash-next",
            input_uncached: 50_000,
            cache_read: 150_000,
            output: 10_000,
          },
        ],
      }),
    }),
  );
  expect(ingestPi.status).toBe(200);

  // Cross-member ownership guard on `POST /transcript` (`403 SESSION_MEMBER_MISMATCH`).
  const mismatchIngest = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({
        conv_id: "http-claude-1",
        harness: "codex",
        turns: [{ seq: 3, role: "user", ts: "2026-12-13T10:02:00.000Z", text: "Hijack attempt" }],
      }),
    }),
  );
  expect(mismatchIngest.status).toBe(403);
  expect(await mismatchIngest.json()).toMatchObject({ error: "SESSION_MEMBER_MISMATCH" });

  // Non-private projectless session with exact cost_usd on same model as estimated row
  // (verifies both `private_calls` accuracy AND mixed exact+estimated cost accuracy).
  const ingestProjectlessExact = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify({
        conv_id: "http-claude-projectless",
        harness: "claude",
        machine: "laptop",
        turns: [
          { seq: 1, role: "user", ts: "2026-12-14T08:00:00.000Z", text: "Quick ad-hoc question" },
        ],
        usage: [
          {
            id: "http-u-exact-1",
            ts: "2026-12-14T08:00:05.000Z",
            model: "claude-opus-4-6",
            input_uncached: 50_000,
            cache_read: 50_000,
            output: 5_000,
            cost_usd: 0.42,
          },
        ],
      }),
    }),
  );
  expect(ingestProjectlessExact.status).toBe(200);

  // Anonymous private usage + previous month usage (for 12-month trend).
  const ingestPrivAndNov = await app.fetch(
    new Request("http://librarian.local/transcript", {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify({
        harness: "claude",
        is_private: true,
        usage: [
          {
            id: "http-u-priv",
            ts: "2026-12-13T12:00:00.000Z",
            model: "sonnet-4.6",
            input_uncached: 10_000,
            cache_read: 40_000,
            output: 5_000,
          },
          {
            id: "http-u-nov",
            ts: "2026-11-15T12:00:00.000Z",
            model: "sonnet-4.6",
            input_uncached: 20_000,
            cache_read: 80_000,
            output: 8_000,
          },
        ],
      }),
    }),
  );
  expect(ingestPrivAndNov.status).toBe(200);

  // `POST /mcp` JSON-RPC 2.0 flow: initialize -> tools/list -> tools/call (all 4 + error + extension).
  const mcpCall = async (payload: Record<string, unknown>) =>
    app.fetch(
      new Request("http://librarian.local/mcp", {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify(payload),
      }),
    );

  const initRes = await mcpCall({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  expect(initRes.status).toBe(200);
  const initJson = (await initRes.json()) as {
    result: { protocolVersion: string; instructions: string };
  };
  expect(initJson.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
  expect(initJson.result.instructions).toContain("Always prefer pnpm over npm.");

  const notifRes = await mcpCall({ jsonrpc: "2.0", method: "notifications/initialized" });
  expect(notifRes.status).toBe(202);

  const listToolsRes = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const listToolsJson = (await listToolsRes.json()) as { result: { tools: { name: string }[] } };
  expect(listToolsJson.result.tools.map((t) => t.name)).toEqual([
    "list_sessions",
    "search_sessions",
    "read_session",
    "query_sessions",
    "cloud_ping",
    "cloud_boom",
  ]);

  // `ping` and JSON-RPC error codes (-32700, -32600, -32601, -32602, 413 oversized).
  const pingRes = await mcpCall({ jsonrpc: "2.0", id: "p1", method: "ping" });
  expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: "p1", result: {} });

  const parseErrRes = await app.fetch(
    new Request("http://librarian.local/mcp", {
      method: "POST",
      headers: authedHeaders,
      body: "{bad json",
    }),
  );
  expect(parseErrRes.status).toBe(400);
  expect(await parseErrRes.json()).toMatchObject({ error: { code: -32700 } });

  const badRpcRes = await mcpCall({ jsonrpc: "1.0", id: "b1", method: "ping" });
  expect(badRpcRes.status).toBe(400);
  expect(await badRpcRes.json()).toMatchObject({ error: { code: -32600 } });

  const unknownMethodRes = await mcpCall({ jsonrpc: "2.0", id: "u1", method: "resources/list" });
  expect(await unknownMethodRes.json()).toMatchObject({ error: { code: -32601 } });

  const unknownToolRes = await mcpCall({
    jsonrpc: "2.0",
    id: "u2",
    method: "tools/call",
    params: { name: "write_memory", arguments: {} },
  });
  expect(await unknownToolRes.json()).toMatchObject({ error: { code: -32602 } });

  const oversizedMcpRes = await app.fetch(
    new Request("http://librarian.local/mcp", {
      method: "POST",
      headers: authedHeaders,
      body: " ".repeat(MAX_JSON_BODY_BYTES + 16),
    }),
  );
  expect(oversizedMcpRes.status).toBe(413);

  // Call all 4 core MCP tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
  const callList = await mcpCall({
    jsonrpc: "2.0",
    id: 30,
    method: "tools/call",
    params: { name: "list_sessions", arguments: { limit: 10 } },
  });
  const callListJson = (await callList.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callListJson.result.isError).toBe(false);
  expect(JSON.parse(callListJson.result.content[0]!.text).total_count).toBeGreaterThanOrEqual(3);

  const callSearch = await mcpCall({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "search_sessions", arguments: { query: "rollups" } },
  });
  const callSearchJson = (await callSearch.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callSearchJson.result.isError).toBe(false);
  expect(JSON.parse(callSearchJson.result.content[0]!.text)).toMatchObject({ total_matches: 1 });

  const callRead = await mcpCall({
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "read_session", arguments: { reads: [{ session_id: "http-claude-1" }] } },
  });
  const callReadJson = (await callRead.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callReadJson.result.isError).toBe(false);
  expect(JSON.parse(callReadJson.result.content[0]!.text).reads[0]?.found).toBe(true);

  const callSqlOk = await mcpCall({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "query_sessions", arguments: { sql: "SELECT count(*) AS n FROM sessions" } },
  });
  const callSqlOkJson = (await callSqlOk.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callSqlOkJson.result.isError).toBe(false);

  // Blocked SQL returns structured `isError: true` with teaching message (never 500 or stack trace).
  const callSqlBlocked = await mcpCall({
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "query_sessions", arguments: { sql: "DROP TABLE sessions" } },
  });
  const callSqlBlockedJson = (await callSqlBlocked.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callSqlBlockedJson.result.isError).toBe(true);
  expect(callSqlBlockedJson.result.content[0]!.text).toContain("[SQL_NOT_SELECT]");

  // Unexpected thrown error returns sanitized `isError: true` with ZERO internal error/stack leakage.
  const callBoom = await mcpCall({
    jsonrpc: "2.0",
    id: 51,
    method: "tools/call",
    params: { name: "cloud_boom", arguments: {} },
  });
  const callBoomJson = (await callBoom.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(callBoomJson.result.isError).toBe(true);
  expect(callBoomJson.result.content[0]!.text).toBe("Tool execution failed.");
  expect(callBoomJson.result.content[0]!.text).not.toContain("INTERNAL_DB_SECRET_LEAK_CHECK");

  const callExt = await mcpCall({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "cloud_ping", arguments: {} },
  });
  const callExtJson = (await callExt.json()) as {
    result: { isError: boolean; content: { text: string }[] };
  };
  expect(JSON.parse(callExtJson.result.content[0]!.text)).toEqual({ pong: true });

  // -------------------------------------------------------------------------
  // 3. Analytics over `usage_daily` & `mcp_events` + Pricing Overrides + Settings API
  // -------------------------------------------------------------------------
  const usageStats = getUsageAnalytics(db, { month: "2026-12" });
  expect(usageStats.month).toBe("2026-12");
  expect(usageStats.overview.calls).toBe(4); // claude + pi + projectless exact claude + private claude
  // Projectless non-private session MUST NOT be counted as private!
  expect(usageStats.overview.private_calls).toBe(1);
  expect(usageStats.overview.private_tokens).toBe(55_000);
  expect(usageStats.overview.cache_hit_rate).toBeGreaterThan(0.8);
  expect(usageStats.overview.cost_usd).toBeGreaterThan(0.42);
  expect(usageStats.overview.cache_savings_usd).toBeGreaterThan(0);
  expect(usageStats.monthly_trend.map((m) => m.month)).toEqual(["2026-11", "2026-12"]);
  // Mixed exact + estimated rows for `opus-4.6` must match between overview and 12-month trend!
  const decTrend = usageStats.monthly_trend.find((m) => m.month === "2026-12")!;
  expect(decTrend.cost_usd).toBeCloseTo(usageStats.overview.cost_usd, 5);
  expect(usageStats.daily_sparkline).toHaveLength(2);
  expect(usageStats.platforms.map((p) => p.harness)).toContain("claude");
  expect(usageStats.platforms.map((p) => p.harness)).toContain("pi");
  const claudePlatform = usageStats.platforms.find((p) => p.harness === "claude")!;
  const opusBreakdown = claudePlatform.models.find((m) => m.model === "opus-4.6")!;
  expect(opusBreakdown.cost_source).toBe("mixed");
  expect(opusBreakdown.cost_usd).toBeGreaterThan(0.42);
  const piPlatform = usageStats.platforms.find((p) => p.harness === "pi")!;
  expect(piPlatform.models[0]?.model).toBe("qwen3.8-flash-next");
  expect(piPlatform.models[0]?.cost_usd).toBe(0);
  expect(usageStats.top_sessions.map((s) => s.session_id)).toContain("http-claude-1");

  // Dimension filters (`project`, `harness`, `machine`, `member_id`) narrow results accurately.
  const filteredByProject = getUsageAnalytics(db, {
    month: "2026-12",
    project: "the-librarian",
    machine: "marvin",
    harness: "pi",
    member_id: "alice",
  });
  expect(filteredByProject.overview.calls).toBe(1);
  expect(filteredByProject.overview.private_calls).toBe(0);

  // Pricing overrides persisted in `meta`, served via `GET/PUT /api/pricing`, and safe against `__proto__`.
  const getPricingRes = await app.fetch(
    new Request("http://librarian.local/api/pricing", { headers: authedHeaders }),
  );
  expect(getPricingRes.status).toBe(200);
  expect(await getPricingRes.json()).toMatchObject({ overrides: {} });

  const protoAttackRes = await app.fetch(
    new Request("http://librarian.local/api/pricing", {
      method: "PUT",
      headers: authedHeaders,
      body: '{"overrides":{"__proto__":{"inputUncached":1,"cacheRead":0,"cacheWrite":0,"output":1}}}',
    }),
  );
  expect(protoAttackRes.status).toBe(400);

  const putPricingRes = await app.fetch(
    new Request("http://librarian.local/api/pricing", {
      method: "PUT",
      headers: authedHeaders,
      body: JSON.stringify({
        overrides: {
          "qwen3.8-flash-next": {
            inputUncached: 0.1,
            cacheRead: 0.01,
            cacheWrite: 0.1,
            output: 0.2,
          },
        },
      }),
    }),
  );
  expect(putPricingRes.status).toBe(200);
  expect(readPricingOverrides(db)["qwen3.8-flash-next"]?.output).toBe(0.2);

  // Also test direct `writePricingOverrides` rejection of prototype keys.
  expect(() =>
    writePricingOverrides(db, {
      constructor: { inputUncached: 1, cacheRead: 0, cacheWrite: 0, output: 1 },
    }),
  ).toThrow();

  const usageHttpRes = await app.fetch(
    new Request("http://librarian.local/api/analytics/usage?month=2026-12", {
      headers: authedHeaders,
    }),
  );
  expect(usageHttpRes.status).toBe(200);
  const usageHttpJson = (await usageHttpRes.json()) as ReturnType<typeof getUsageAnalytics>;
  expect(usageHttpJson.platforms.find((p) => p.harness === "pi")?.cost_usd).toBeGreaterThan(0);

  // A plain member sees team totals but not per-member spend (no breakdown, facet or filter).
  const memberUsage = async (query: string) =>
    (await (
      await app.fetch(
        new Request(`http://librarian.local/api/analytics/usage?month=2026-12${query}`, {
          headers: { authorization: `Bearer ${memberToken}` },
        }),
      )
    ).json()) as ReturnType<typeof getUsageAnalytics>;
  const asMember = await memberUsage("");
  expect(asMember.breakdowns.members).toEqual([]);
  expect(asMember.facets.members).toEqual([]);
  expect(asMember.overview.calls).toBe(usageHttpJson.overview.calls);
  expect((await memberUsage("&member_id=nobody")).overview.calls).toBe(asMember.overview.calls);
  expect(
    (await (
      await app.fetch(
        new Request("http://librarian.local/api/analytics/usage?month=2026-12&member_id=nobody", {
          headers: authedHeaders,
        }),
      )
    ).json()) as ReturnType<typeof getUsageAnalytics>,
  ).toMatchObject({ overview: { calls: 0 } });

  // MCP analytics over the 5 core tool calls executed via `POST /mcp` + HTTP `/api/analytics/mcp`.
  const mcpStats = getMcpAnalytics(db, { harness: "claude", member_id: "alice" });
  expect(mcpStats.overview.total_calls).toBe(5); // list + search + read + 2 query_sessions
  expect(mcpStats.overview.error_calls).toBe(1);
  expect(mcpStats.overview.sql_escape_rate).toBeCloseTo(2 / 5, 5);
  expect(mcpStats.errors_by_code).toEqual([{ error_code: "SQL_NOT_SELECT", count: 1 }]);
  expect(mcpStats.by_tool.map((t) => t.tool)).toContain("list_sessions");
  expect(mcpStats.by_tool.map((t) => t.tool)).toContain("read_session");
  expect(mcpStats.by_caller[0]).toMatchObject({ harness: "claude", model: "opus-4.6", calls: 5 });

  const mcpHttpRes = await app.fetch(
    new Request("http://librarian.local/api/analytics/mcp?harness=claude", {
      headers: authedHeaders,
    }),
  );
  expect(mcpHttpRes.status).toBe(200);
  expect(await mcpHttpRes.json()).toMatchObject({ overview: { total_calls: 5 } });

  // Dashboard session routes: `/api/sessions`, `/api/sessions/search` (FTS, exact, 400, 429),
  // `/api/sessions/:id` (window + resume), `POST /api/sessions/:id/title` (200 + 404 + RBAC 403),
  // `GET/PUT /api/settings`, `DELETE /api/sessions/:id` (RBAC 403 + 200 + 404).
  const listHttpRes = await app.fetch(
    new Request("http://librarian.local/api/sessions?project=the-librarian&sort=newest", {
      headers: authedHeaders,
    }),
  );
  expect(listHttpRes.status).toBe(200);
  expect(await listHttpRes.json()).toMatchObject({ total_count: 2 });

  const searchFtsRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/search?q=rollups", {
      headers: authedHeaders,
    }),
  );
  expect(searchFtsRes.status).toBe(200);
  expect(await searchFtsRes.json()).toMatchObject({ total_matches: 1 });

  const searchExactRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/search?q=Usage%20daily&mode=exact", {
      headers: authedHeaders,
    }),
  );
  expect(searchExactRes.status).toBe(200);
  expect(await searchExactRes.json()).toMatchObject({ total_matches: 1 });

  const searchEmptyRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/search", { headers: authedHeaders }),
  );
  expect(searchEmptyRes.status).toBe(400);

  // Exhausted SQL row budget maps to HTTP 429 on exact search.
  const tightBudget = new HourlyRowsReadBudget(1);
  tightBudget.record("alice", 1);
  const tightApp = createLibrarianApp({
    db,
    sqlBudget: tightBudget,
    authenticate: () => ({ authenticated: true, memberId: "alice", role: "owner" }),
  });
  const budgetRes = await tightApp.fetch(
    new Request("http://librarian.local/api/sessions/search?q=rollups&mode=exact"),
  );
  expect(budgetRes.status).toBe(429);
  expect(await budgetRes.json()).toMatchObject({ error: "ROW_BUDGET" });

  const readWinRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-claude-1?from_seq=1&to_seq=2", {
      headers: authedHeaders,
    }),
  );
  expect(readWinRes.status).toBe(200);
  expect(await readWinRes.json()).toMatchObject({ found: true, mode: "window" });

  const readResumeRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-claude-1?mode=resume", {
      headers: authedHeaders,
    }),
  );
  expect(readResumeRes.status).toBe(200);
  expect(await readResumeRes.json()).toMatchObject({ found: true, mode: "resume" });

  // RBAC: `role: "member"` (bob) cannot title or delete alice's session.
  const memberTitleRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-pi-1/title", {
      method: "POST",
      headers: memberHeaders,
    }),
  );
  expect(memberTitleRes.status).toBe(403);

  const memberDelRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-pi-1", {
      method: "DELETE",
      headers: memberHeaders,
    }),
  );
  expect(memberDelRes.status).toBe(403);

  const ownerTitleRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-pi-1/title", {
      method: "POST",
      headers: authedHeaders,
    }),
  );
  expect(ownerTitleRes.status).toBe(200);
  expect(await ownerTitleRes.json()).toMatchObject({ source: "llm" });

  const missingTitleRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/no-such-session/title", {
      method: "POST",
      headers: authedHeaders,
    }),
  );
  expect(missingTitleRes.status).toBe(404);

  const settingsGetBefore = await app.fetch(
    new Request("http://librarian.local/api/settings", { headers: authedHeaders }),
  );
  expect(settingsGetBefore.status).toBe(200);
  expect(await settingsGetBefore.json()).toEqual({
    summaries_enabled: false,
    tool_breadcrumbs_enabled: true,
    retention_days: null,
  });

  const settingsPut = await app.fetch(
    new Request("http://librarian.local/api/settings", {
      method: "PUT",
      headers: authedHeaders,
      body: JSON.stringify({ summaries_enabled: true, retention_days: 90 }),
    }),
  );
  expect(settingsPut.status).toBe(200);
  expect(await settingsPut.json()).toEqual({
    summaries_enabled: true,
    tool_breadcrumbs_enabled: true,
    retention_days: 90,
  });

  const delRes = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-pi-1", {
      method: "DELETE",
      headers: authedHeaders,
    }),
  );
  expect(delRes.status).toBe(200);
  const readDeleted = await app.fetch(
    new Request("http://librarian.local/api/sessions/http-pi-1", { headers: authedHeaders }),
  );
  expect(readDeleted.status).toBe(404);
}
