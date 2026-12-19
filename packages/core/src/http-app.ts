// Shared Web-Standard Hono HTTP router for The Librarian 2.0 (spec §3, §8).
//
// Identical routes serve BOTH self-hosted Node (`@the-librarian/server-node`)
// and Cloudflare Workers / Durable Objects (`the-librarian-cloud`), separated
// cleanly by the injected `AuthContext` seam and optional `ToolRegistry` / `LlmClient`.

import { createTranscriptReceiver } from "./transcript-upload.js";
import { Hono } from "hono";
import {
  getMcpAnalytics,
  getUsageAnalytics,
  readPricingOverrides,
  writePricingOverrides,
} from "./analytics.js";
import { LATEST_SCHEMA_VERSION } from "./db/migrate.js";
import type { SqlDb } from "./db/types.js";
import { importVault, InvalidVaultError, MAX_VAULT_ZIP_BYTES } from "./vault-import.js";
import {
  readBoundedBytes,
  BodyTooLargeError,
  MAX_JSON_BODY_BYTES,
  readBoundedText,
} from "./http-body.js";
import { deleteSession, IngestValidationError } from "./ingest.js";
import { createCoreToolRegistry, handleMcpRequest, type ToolRegistry } from "./mcp-server.js";
import { MODEL_PRICING_TABLE, type ModelPrice } from "./model-pricing.js";
import {
  PRIMER_MAX_BYTES,
  readPrimer,
  readPrimerAddendum,
  utf8ByteLength,
  writePrimerAddendum,
} from "./primer.js";
import { listSessions, readSession, RetrievalError, searchSessions } from "./retrieval.js";
import { HourlyRowsReadBudget, SqlGuardError, type RowsReadBudget } from "./sql-guard.js";
import { titleSession, type LlmClient } from "./titler.js";

export const MAX_TRANSCRIPT_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export const SETTINGS_META_KEY = "shelf_settings";

export interface ShelfSettings {
  summaries_enabled: boolean;
  tool_breadcrumbs_enabled: boolean;
  retention_days: number | null;
}

export const DEFAULT_SHELF_SETTINGS: Readonly<ShelfSettings> = {
  summaries_enabled: false,
  tool_breadcrumbs_enabled: true,
  retention_days: null,
};

export interface AuthContext {
  authenticated: boolean;
  memberId?: string | null | undefined;
  harness?: string | null | undefined;
  model?: string | null | undefined;
  allowPrivateMode?: boolean | undefined;
  role?: "owner" | "admin" | "member" | undefined;
}

export interface LibrarianAppDeps {
  db: SqlDb;
  /**
   * Authenticate an incoming HTTP request (every route except `GET /healthz`).
   * Return `{ authenticated: true, ... }` to proceed, or `null` / `{ authenticated: false }`
   * to respond with `401 Unauthorized`. Never log or echo bearer tokens.
   */
  authenticate: (request: Request) => AuthContext | null | Promise<AuthContext | null>;
  /** Optional custom/extended MCP tool registry (defaults to the 4 core read-only tools). */
  toolRegistry?: ToolRegistry | undefined;
  /** Optional hourly SQL rowsRead budget (defaults to a fresh `HourlyRowsReadBudget`). */
  sqlBudget?: RowsReadBudget | undefined;
  /** Optional bounded LLM client for manual/on-demand session titling (`POST /api/sessions/:id/title`). */
  llmClient?: LlmClient | null | undefined;
  /** Optional hook to mount extra runtime-specific routes (e.g. Cloud billing/teams, self-hosted pairing/export). */
  extendApp?: ((app: Hono<{ Variables: { auth: AuthContext } }>) => void) | undefined;
  serverVersion?: string | undefined;
}

export function readShelfSettings(db: SqlDb): ShelfSettings {
  const row = db.queryReadOnly<{ value: string }>(`SELECT value FROM meta WHERE key = ?`, [
    SETTINGS_META_KEY,
  ]).rows[0];
  if (!row?.value) return { ...DEFAULT_SHELF_SETTINGS };
  try {
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    const retention =
      typeof parsed.retention_days === "number" &&
      Number.isInteger(parsed.retention_days) &&
      parsed.retention_days >= 1 &&
      parsed.retention_days <= 3650
        ? parsed.retention_days
        : null;
    return {
      summaries_enabled:
        typeof parsed.summaries_enabled === "boolean"
          ? parsed.summaries_enabled
          : DEFAULT_SHELF_SETTINGS.summaries_enabled,
      tool_breadcrumbs_enabled:
        typeof parsed.tool_breadcrumbs_enabled === "boolean"
          ? parsed.tool_breadcrumbs_enabled
          : DEFAULT_SHELF_SETTINGS.tool_breadcrumbs_enabled,
      retention_days: retention,
    };
  } catch {
    return { ...DEFAULT_SHELF_SETTINGS };
  }
}

export function writeShelfSettings(db: SqlDb, patch: Partial<ShelfSettings>): ShelfSettings {
  const current = readShelfSettings(db);
  let retention = current.retention_days;
  if (patch.retention_days !== undefined) {
    if (patch.retention_days === null) {
      retention = null;
    } else if (
      typeof patch.retention_days === "number" &&
      Number.isInteger(patch.retention_days) &&
      patch.retention_days >= 1 &&
      patch.retention_days <= 3650
    ) {
      retention = patch.retention_days;
    } else {
      throw new Error("retention_days must be null or an integer between 1 and 3650.");
    }
  }
  const next: ShelfSettings = {
    summaries_enabled:
      typeof patch.summaries_enabled === "boolean"
        ? patch.summaries_enabled
        : current.summaries_enabled,
    tool_breadcrumbs_enabled:
      typeof patch.tool_breadcrumbs_enabled === "boolean"
        ? patch.tool_breadcrumbs_enabled
        : current.tool_breadcrumbs_enabled,
    retention_days: retention,
  };
  db.exec(
    `INSERT INTO meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [SETTINGS_META_KEY, JSON.stringify(next)],
  );
  return next;
}

function parseOptionalIntParam(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

function parseOptionalBoolParam(raw: string | undefined): boolean | undefined {
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return undefined;
}

function isAdminOrOwner(auth: AuthContext): boolean {
  return auth.role !== "member";
}

function canMutateSession(
  db: SqlDb,
  sessionId: string,
  auth: AuthContext,
): "ok" | "not_found" | "forbidden" {
  if (isAdminOrOwner(auth)) return "ok";
  const row = db.queryReadOnly<{ member_id: string | null }>(
    `SELECT member_id FROM sessions WHERE id = ?`,
    [sessionId],
  ).rows[0];
  if (!row) return "not_found";
  if (!auth.memberId || row.member_id !== auth.memberId) {
    return "forbidden";
  }
  return "ok";
}

async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<
  { ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string; message: string }
> {
  let rawText: string;
  try {
    rawText = await readBoundedText(request, maxBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return {
        ok: false,
        status: 413,
        error: "PAYLOAD_TOO_LARGE",
        message: `Request body exceeds ${maxBytes}-byte limit.`,
      };
    }
    return {
      ok: false,
      status: 400,
      error: "INVALID_JSON",
      message: "Failed to read request body.",
    };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) };
  } catch {
    return {
      ok: false,
      status: 400,
      error: "INVALID_JSON",
      message: "Request body must be valid JSON.",
    };
  }
}

/**
 * Create the shared Web-Standard Hono HTTP application for The Librarian 2.0.
 */
export function createLibrarianApp(
  deps: LibrarianAppDeps,
): Hono<{ Variables: { auth: AuthContext } }> {
  const app = new Hono<{ Variables: { auth: AuthContext } }>();
  const registry = deps.toolRegistry ?? createCoreToolRegistry(deps.db);
  const sqlBudget = deps.sqlBudget ?? new HourlyRowsReadBudget();

  // Public health probe (zero auth, zero content).
  app.get("/healthz", (c) =>
    c.json({
      ok: true,
      schema_version: LATEST_SCHEMA_VERSION,
      version: deps.serverVersion ?? "2.0.0",
    }),
  );

  // Auth middleware protecting all routes except `GET /healthz`.
  app.use("*", async (c, next) => {
    if (c.req.method === "GET" && c.req.path === "/healthz") {
      await next();
      return;
    }
    const auth = await deps.authenticate(c.req.raw);
    if (!auth || !auth.authenticated) {
      return c.json({ error: "UNAUTHORIZED", message: "Authentication required." }, 401);
    }
    c.set("auth", auth);
    await next();
  });

  // Shelf capture policy for harness hooks. Self-hosted shelves are always
  // personal. Librarian Cloud's Worker answers `/shelf/policy` before requests reach a shelf
  // Durable Object (it knows the account's org); `deps.extendApp` routes registered later
  // cannot override this handler.
  app.get("/shelf/policy", (c) =>
    c.json({
      shelf: { kind: "personal", name: null },
      allow_private_mode: c.get("auth").allowPrivateMode !== false,
    }),
  );

  // Session-start Primer (default primer + <=2 KB Global AGENTS.md addendum).
  app.get("/primer.md", (c) => {
    return c.text(readPrimer(deps.db), 200, {
      "content-type": "text/markdown; charset=utf-8",
    });
  });

  // Streamable HTTP MCP endpoint.
  app.post("/mcp", async (c) => {
    const auth = c.get("auth");
    const headerHarness = c.req.header("x-librarian-harness");
    const headerModel = c.req.header("x-librarian-model");
    return handleMcpRequest(c.req.raw, {
      db: deps.db,
      registry,
      sqlBudget,
      caller: {
        memberId: auth.memberId,
        harness: auth.harness ?? headerHarness,
        model: auth.model ?? headerModel,
      },
      serverVersion: deps.serverVersion,
    });
  });

  // Transcript + token-usage delta ingestion (`POST /transcript`).
  const receiveTranscript = createTranscriptReceiver(deps.db);
  app.post("/transcript", async (c) => {
    const auth = c.get("auth");
    const parsed = await readBoundedJson(c.req.raw, MAX_TRANSCRIPT_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, message: parsed.message }, parsed.status);
    }

    try {
      const result = receiveTranscript(parsed.value, {
        memberId: auth.memberId ?? null,
        allowPrivateMode: auth.allowPrivateMode,
      });
      return c.json(result, 200);
    } catch (err) {
      if (err instanceof IngestValidationError) {
        const status = err.code === "SESSION_MEMBER_MISMATCH" ? 403 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      return c.json({ error: "INGEST_ERROR", message: "Failed to ingest transcript delta." }, 500);
    }
  });

  // Dashboard API — Sessions (L2)
  app.post("/api/import/v1", async (c) => {
    const auth = c.get("auth");
    if (auth.role !== "admin" && auth.role !== "owner")
      return c.json({ error: "FORBIDDEN", message: "Admin or owner role required." }, 403);
    try {
      const bytes = await readBoundedBytes(c.req.raw, MAX_VAULT_ZIP_BYTES);
      return c.json(await importVault(deps.db, bytes, auth.memberId ?? null));
    } catch (error) {
      if (error instanceof BodyTooLargeError)
        return c.json({ error: "TOO_LARGE", message: error.message }, 413);
      if (error instanceof InvalidVaultError)
        return c.json({ error: "INVALID_VAULT", message: error.message }, 400);
      return c.json({ error: "IMPORT_FAILED", message: "Vault import failed." }, 500);
    }
  });

  app.get("/api/sessions", (c) => {
    const q = c.req.query();
    const res = listSessions(
      deps.db,
      {
        from: q.from,
        to: q.to,
        project: q.project,
        harness: q.harness,
        machine: q.machine,
        member_id: q.member_id,
        scope: q.scope === "documents" ? "documents" : undefined,
        sort: q.sort === "oldest" ? "oldest" : "newest",
        count_only: parseOptionalBoolParam(q.count_only),
        has_failed_tools: parseOptionalBoolParam(q.has_failed_tools),
        limit: parseOptionalIntParam(q.limit),
        offset: parseOptionalIntParam(q.offset),
      },
      { recordTelemetry: false },
    );
    return c.json(res);
  });

  app.get("/api/sessions/search", (c) => {
    const q = c.req.query();
    try {
      const res = searchSessions(
        deps.db,
        {
          query: q.q ?? q.query ?? "",
          scope:
            q.scope === "turns" || q.scope === "tools" || q.scope === "documents" ? q.scope : "all",
          mode: q.mode === "exact" ? "exact" : "fts",
          session_id: q.session_id,
          from: q.from,
          to: q.to,
          project: q.project,
          harness: q.harness,
          machine: q.machine,
          member_id: q.member_id,
          tool_ok: parseOptionalBoolParam(q.tool_ok),
          context_turns: parseOptionalIntParam(q.context_turns),
          limit: parseOptionalIntParam(q.limit),
          offset: parseOptionalIntParam(q.offset),
        },
        { recordTelemetry: false, sqlBudget, caller: { memberId: c.get("auth").memberId } },
      );
      return c.json(res);
    } catch (err) {
      if (err instanceof RetrievalError || err instanceof SqlGuardError) {
        const status = err.code === "ROW_BUDGET" ? 429 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      return c.json({ error: "SEARCH_ERROR", message: "Search request failed." }, 500);
    }
  });

  app.get("/api/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const q = c.req.query();
    try {
      const res = readSession(
        deps.db,
        {
          reads: [
            {
              session_id: sessionId,
              mode: q.mode === "resume" ? "resume" : "window",
              from_seq: parseOptionalIntParam(q.from_seq),
              to_seq: parseOptionalIntParam(q.to_seq),
              around_seq: parseOptionalIntParam(q.around_seq),
              window: parseOptionalIntParam(q.window),
              max_chars: parseOptionalIntParam(q.max_chars),
            },
          ],
        },
        { recordTelemetry: false },
      );
      const item = res.reads[0]!;
      if (!item.found) {
        return c.json({ error: "NOT_FOUND", message: "Session not found." }, 404);
      }
      return c.json(item);
    } catch (err) {
      if (err instanceof RetrievalError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      return c.json({ error: "READ_ERROR", message: "Failed to read session." }, 500);
    }
  });

  app.delete("/api/sessions/:id", (c) => {
    const sessionId = c.req.param("id");
    const access = canMutateSession(deps.db, sessionId, c.get("auth"));
    if (access === "not_found") {
      return c.json({ error: "NOT_FOUND", message: "Session not found." }, 404);
    }
    if (access === "forbidden") {
      return c.json(
        { error: "FORBIDDEN", message: "Members can only delete their own sessions." },
        403,
      );
    }
    const res = deleteSession(deps.db, sessionId);
    if (!res.deleted) {
      return c.json({ error: "NOT_FOUND", message: "Session not found." }, 404);
    }
    return c.json(res);
  });

  app.post("/api/sessions/:id/title", async (c) => {
    const sessionId = c.req.param("id");
    const access = canMutateSession(deps.db, sessionId, c.get("auth"));
    if (access === "not_found") {
      return c.json({ error: "NOT_FOUND", message: "Session not found." }, 404);
    }
    if (access === "forbidden") {
      return c.json(
        { error: "FORBIDDEN", message: "Members can only title their own sessions." },
        403,
      );
    }
    const res = await titleSession(deps.db, sessionId, { llmClient: deps.llmClient });
    if (!res) {
      return c.json({ error: "NOT_FOUND", message: "Session not found." }, 404);
    }
    return c.json(res);
  });

  // Dashboard API — Usage & Spend Analytics (`usage_daily`)
  app.get("/api/analytics/usage", (c) => {
    const q = c.req.query();
    // Per-member spend is for owners/admins; a plain member of an org shelf sees team totals
    // but not colleagues' individual spend (no member breakdown, facet or filter).
    const canSeeMembers = c.get("auth").role !== "member";
    const res = getUsageAnalytics(deps.db, {
      month: q.month,
      project: q.project,
      harness: q.harness,
      machine: q.machine,
      member_id: canSeeMembers ? q.member_id : undefined,
    });
    if (!canSeeMembers) {
      res.breakdowns.members = [];
      res.facets.members = [];
    }
    return c.json(res);
  });

  // Dashboard API — MCP Tool-Usage & Search Quality (`mcp_events`)
  app.get("/api/analytics/mcp", (c) => {
    const q = c.req.query();
    const res = getMcpAnalytics(deps.db, {
      month: q.month,
      harness: q.harness,
      member_id: q.member_id,
    });
    return c.json(res);
  });

  // Dashboard API — Primer / Global AGENTS.md Addendum (<= 2048 UTF-8 bytes)
  app.get("/api/primer", (c) => {
    const addendum = readPrimerAddendum(deps.db);
    const composed = readPrimer(deps.db);
    return c.json({
      addendum,
      total_bytes: utf8ByteLength(composed),
      max_bytes: PRIMER_MAX_BYTES,
      composed,
    });
  });

  app.put("/api/primer", async (c) => {
    if (!isAdminOrOwner(c.get("auth"))) {
      return c.json({ error: "FORBIDDEN", message: "Admin or owner role required." }, 403);
    }
    const parsed = await readBoundedJson(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, message: parsed.message }, parsed.status);
    }
    const body =
      parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
        ? (parsed.value as { addendum?: unknown })
        : {};
    if (typeof body.addendum !== "string") {
      return c.json({ error: "INVALID_INPUT", message: "addendum must be a string." }, 400);
    }
    try {
      const saved = writePrimerAddendum(deps.db, body.addendum);
      return c.json({
        addendum: readPrimerAddendum(deps.db),
        total_bytes: saved.totalBytes,
        max_bytes: PRIMER_MAX_BYTES,
        composed: readPrimer(deps.db),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid primer addendum.";
      return c.json({ error: "PRIMER_TOO_LARGE", message: msg }, 400);
    }
  });

  // Dashboard API — Model Pricing Table + User Overrides
  app.get("/api/pricing", (c) => {
    return c.json({
      version: MODEL_PRICING_TABLE.version,
      defaults: MODEL_PRICING_TABLE.models,
      overrides: readPricingOverrides(deps.db),
    });
  });

  app.put("/api/pricing", async (c) => {
    if (!isAdminOrOwner(c.get("auth"))) {
      return c.json({ error: "FORBIDDEN", message: "Admin or owner role required." }, 403);
    }
    const parsed = await readBoundedJson(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, message: parsed.message }, parsed.status);
    }
    const body =
      parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)
        ? (parsed.value as { overrides?: unknown })
        : {};
    if (!body.overrides || typeof body.overrides !== "object" || Array.isArray(body.overrides)) {
      return c.json({ error: "INVALID_INPUT", message: "overrides must be an object." }, 400);
    }
    try {
      const saved = writePricingOverrides(deps.db, body.overrides as Record<string, ModelPrice>);
      return c.json({
        version: MODEL_PRICING_TABLE.version,
        defaults: MODEL_PRICING_TABLE.models,
        overrides: saved,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid pricing overrides.";
      return c.json({ error: "INVALID_PRICING", message: msg }, 400);
    }
  });

  // Dashboard API — Non-secret Shelf Settings (`meta`)
  app.get("/api/settings", (c) => c.json(readShelfSettings(deps.db)));

  app.put("/api/settings", async (c) => {
    if (!isAdminOrOwner(c.get("auth"))) {
      return c.json({ error: "FORBIDDEN", message: "Admin or owner role required." }, 403);
    }
    const parsed = await readBoundedJson(c.req.raw, MAX_JSON_BODY_BYTES);
    if (!parsed.ok) {
      return c.json({ error: parsed.error, message: parsed.message }, parsed.status);
    }
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      return c.json(
        { error: "INVALID_INPUT", message: "Settings payload must be an object." },
        400,
      );
    }
    try {
      return c.json(writeShelfSettings(deps.db, parsed.value as Partial<ShelfSettings>));
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid settings.";
      return c.json({ error: "INVALID_SETTINGS", message: msg }, 400);
    }
  });

  if (deps.extendApp) {
    deps.extendApp(app);
  }

  return app;
}
