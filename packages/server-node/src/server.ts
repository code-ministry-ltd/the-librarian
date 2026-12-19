// Thin self-hosted Node HTTP server composing `@the-librarian/core`'s Hono app
// with `node:sqlite`, `<data-dir>/config.json` auth & pairing, maintenance scheduler,
// SQLite/JSONL export, and static SPA serving.

import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import {
  BodyTooLargeError,
  createLibrarianApp,
  MAX_JSON_BODY_BYTES,
  MAX_TRANSCRIPT_BODY_BYTES,
  MAX_VAULT_ZIP_BYTES,
  readBoundedText,
  type AuthContext,
  type LlmClient,
} from "@the-librarian/core";
import { openConfigStore, type ConfigStore, type ServerLlmConfig } from "./config.js";
import { buildJsonlExport, buildSqliteBackupBuffer } from "./export.js";
import { startMaintenanceScheduler, type MaintenanceScheduler } from "./scheduler.js";
import { openNodeSqliteDb, type NodeSqliteHandle } from "./sqlite-db.js";
import { serveStaticAsset } from "./static.js";
import { createOpenAiCompatibleLlmClient } from "./titler-client.js";

/** This package's released version (src/ and dist/ both sit one level below package.json). */
const PACKAGE_VERSION = (createRequire(import.meta.url)("../package.json") as { version: string })
  .version;

export const SESSION_COOKIE_NAME = "librarian_session";
const MAX_HTTP_BODY_BYTES = MAX_TRANSCRIPT_BODY_BYTES + 64 * 1024;

export interface StartServerOptions {
  dataDir: string;
  host?: string | undefined;
  port?: number | undefined;
  /** Optional directory containing built `@the-librarian/web` static SPA assets. */
  staticDir?: string | null | undefined;
  /** Optional explicit initial admin token (useful in tests / deterministic provisioning). */
  initialAdminToken?: string | undefined;
  /** Optional injected LLM client override for tests (otherwise built from `config.json`). */
  llmClientOverride?: LlmClient | null | undefined;
  /** Optional override for maintenance interval (`0` disables background interval timer). */
  maintenanceIntervalMs?: number | undefined;
  settleIdleMs?: number | undefined;
  serverVersion?: string | undefined;
}

export interface RunningLibrarianServer {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly sqlite: NodeSqliteHandle;
  readonly configStore: ConfigStore;
  readonly scheduler: MaintenanceScheduler;
  /** Handle a Web-Standard Fetch `Request` directly (also used by the Node HTTP listener). */
  fetch: (request: Request) => Promise<Response>;
  /** Gracefully stop HTTP server, maintenance scheduler, and SQLite connections. */
  close: () => Promise<void>;
}

function parseCookieHeader(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractRequestToken(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (match?.[1]) return match[1];
  }
  return parseCookieHeader(request.headers.get("cookie"), SESSION_COOKIE_NAME);
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

type JsonBodyReadResult =
  { ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string; message: string };

async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<JsonBodyReadResult> {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameUrlOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function isProtectedPath(pathname: string): boolean {
  return (
    pathname === "/healthz" ||
    pathname === "/primer.md" ||
    pathname === "/shelf/policy" ||
    pathname === "/mcp" ||
    pathname === "/transcript" ||
    pathname.startsWith("/api/")
  );
}

async function readNodeRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;

    req.on("data", (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        rejected = true;
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks, total));
    });
    req.on("error", (err) => {
      if (!rejected) reject(err);
    });
  });
}

function isSecureRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto");
  if (proto) return proto.split(",")[0]?.trim().toLowerCase() === "https";
  return new URL(request.url).protocol === "https:";
}

/**
 * Start the self-hosted Node Librarian server.
 */
export async function startLibrarianServer(
  options: StartServerOptions,
): Promise<RunningLibrarianServer> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8787;
  const configStore = openConfigStore(options.dataDir, {
    initialAdminToken: options.initialAdminToken,
  });
  const sqlite = openNodeSqliteDb(`${options.dataDir}/librarian.sqlite`);

  const resolveLlmClient = (): LlmClient | null => {
    if (options.llmClientOverride !== undefined) return options.llmClientOverride;
    const llmCfg = configStore.getConfig().titlerLlm;
    return llmCfg ? createOpenAiCompatibleLlmClient(llmCfg) : null;
  };

  // Dynamic LlmClient so live config updates via `/api/config/titler` take effect immediately.
  const dynamicLlmClient: LlmClient = {
    complete(req) {
      const active = resolveLlmClient();
      if (!active) {
        return Promise.reject(new Error("Session titler LLM is not configured."));
      }
      return active.complete(req);
    },
  };

  // Admin token receives `role: "owner"`; paired remote machine tokens receive `role: "member"`
  // so a leaked client token can capture & search via MCP without gaining server-admin privileges.
  const authenticate = (request: Request): AuthContext | null => {
    const token = extractRequestToken(request);
    if (!token) return null;
    const verdict = configStore.verifyToken(token);
    if (!verdict.valid) return null;
    return {
      authenticated: true,
      memberId: null,
      allowPrivateMode: true,
      role: verdict.kind === "admin" ? "owner" : "member",
    };
  };

  const requireOwner = (auth: AuthContext): boolean => auth.role === "owner";

  const coreApp = createLibrarianApp({
    db: sqlite.db,
    authenticate,
    llmClient: dynamicLlmClient,
    serverVersion: options.serverVersion ?? PACKAGE_VERSION,
    extendApp(app) {
      app.get("/api/auth/me", (c) =>
        c.json({
          authenticated: true,
          mode: "self-hosted",
          role: c.get("auth").role ?? "owner",
          titler_configured: resolveLlmClient() !== null,
        }),
      );

      app.get("/api/devices", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        return c.json({
          devices: configStore.listDevices(),
          active_pairing_codes: configStore.activePairingCodeCount(),
        });
      });

      app.post("/api/pairing/code", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        const rec = configStore.createPairingCode();
        return c.json(
          {
            code: rec.code,
            expires_at: rec.expiresAtIso,
          },
          201,
          { "cache-control": "no-store" },
        );
      });

      app.delete("/api/devices/:id", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        const revoked = configStore.revokeDevice(c.req.param("id"));
        if (!revoked) {
          return c.json({ error: "NOT_FOUND", message: "Device not found." }, 404);
        }
        return c.json({ revoked: true });
      });

      app.get("/api/config/titler", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        return c.json(configStore.getPublicTitlerConfig());
      });

      app.put("/api/config/titler", async (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        const parsed = await readBoundedJsonBody(c.req.raw, MAX_JSON_BODY_BYTES);
        if (!parsed.ok) {
          return c.json({ error: parsed.error, message: parsed.message }, parsed.status);
        }
        if (parsed.value === null) {
          return c.json(configStore.setTitlerLlm(null));
        }
        if (!isPlainObject(parsed.value)) {
          return c.json(
            { error: "INVALID_INPUT", message: "Body must be an object or null." },
            400,
          );
        }
        const obj = parsed.value;
        if (obj.clear === true) {
          return c.json(configStore.setTitlerLlm(null));
        }
        const existing = configStore.getConfig().titlerLlm;
        const nextBaseUrl = typeof obj.base_url === "string" ? obj.base_url.trim() : "";
        const nextModel = typeof obj.model === "string" ? obj.model.trim() : "";

        // Never forward a previously stored API key to a different origin if `base_url` changed.
        let resolvedApiKey: string | undefined;
        if (typeof obj.api_key === "string") {
          resolvedApiKey = obj.api_key.trim().length > 0 ? obj.api_key.trim() : undefined;
        } else if (existing?.apiKey && sameUrlOrigin(nextBaseUrl, existing.baseUrl)) {
          resolvedApiKey = existing.apiKey;
        }

        const nextConfig: ServerLlmConfig = {
          baseUrl: nextBaseUrl,
          model: nextModel,
          ...(resolvedApiKey !== undefined ? { apiKey: resolvedApiKey } : {}),
        };
        try {
          return c.json(configStore.setTitlerLlm(nextConfig));
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Invalid titler configuration.";
          return c.json({ error: "INVALID_CONFIG", message: msg }, 400);
        }
      });

      app.get("/api/export/jsonl", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        const jsonl = buildJsonlExport(sqlite.db);
        return new Response(jsonl, {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson; charset=utf-8",
            "content-disposition": 'attachment; filename="librarian-export.jsonl"',
            "cache-control": "no-store",
          },
        });
      });

      app.get("/api/export/sqlite", (c) => {
        if (!requireOwner(c.get("auth"))) {
          return c.json({ error: "FORBIDDEN", message: "Admin token required." }, 403);
        }
        const buf = buildSqliteBackupBuffer(sqlite);
        return new Response(new Uint8Array(buf), {
          status: 200,
          headers: {
            "content-type": "application/vnd.sqlite3",
            "content-disposition": 'attachment; filename="librarian-backup.sqlite"',
            "cache-control": "no-store",
          },
        });
      });
    },
  });

  const handleRequest = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname } = url;

    // Public auth/pairing routes (explicitly outside coreApp's bearer middleware).
    if (request.method === "POST" && pathname === "/api/auth/login") {
      const parsed = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error, message: parsed.message }, parsed.status);
      }
      if (!isPlainObject(parsed.value)) {
        return jsonResponse(
          { error: "INVALID_INPUT", message: "Body must be a JSON object." },
          400,
        );
      }
      const token = typeof parsed.value.token === "string" ? parsed.value.token.trim() : "";
      const verdict = configStore.verifyToken(token);
      if (!verdict.valid) {
        return jsonResponse({ error: "UNAUTHORIZED", message: "Invalid access token." }, 401);
      }
      const cookieFlags = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        "HttpOnly",
        "SameSite=Strict",
        "Path=/",
        ...(isSecureRequest(request) ? ["Secure"] : []),
      ].join("; ");
      return jsonResponse({ authenticated: true, kind: verdict.kind }, 200, {
        "set-cookie": cookieFlags,
        "cache-control": "no-store",
      });
    }

    if (request.method === "POST" && pathname === "/api/auth/logout") {
      const clearCookie = `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
      return jsonResponse({ ok: true }, 200, {
        "set-cookie": clearCookie,
        "cache-control": "no-store",
      });
    }

    if (request.method === "POST" && pathname === "/api/pairing/exchange") {
      const parsed = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      if (!parsed.ok) {
        return jsonResponse({ error: parsed.error, message: parsed.message }, parsed.status);
      }
      if (!isPlainObject(parsed.value)) {
        return jsonResponse(
          { error: "INVALID_INPUT", message: "Body must be a JSON object." },
          400,
        );
      }
      const res = configStore.exchangePairingCode(
        typeof parsed.value.code === "string" ? parsed.value.code : "",
        typeof parsed.value.label === "string" ? parsed.value.label : "",
      );
      if (!res.ok) {
        const status = res.code === "RATE_LIMITED" ? 429 : res.code === "INVALID_LABEL" ? 400 : 401;
        return jsonResponse({ error: res.code, message: res.message }, status, {
          "cache-control": "no-store",
        });
      }
      return jsonResponse({ device: res.device, token: res.token }, 201, {
        "cache-control": "no-store",
      });
    }

    if (isProtectedPath(pathname)) {
      return coreApp.fetch(request);
    }

    const staticResp = serveStaticAsset(request, options.staticDir);
    if (staticResp) return staticResp;

    return jsonResponse({ error: "NOT_FOUND", message: "Route not found." }, 404);
  };

  const scheduler = startMaintenanceScheduler({
    db: sqlite.db,
    getLlmClient: resolveLlmClient,
    intervalMs: options.maintenanceIntervalMs,
    settleIdleMs: options.settleIdleMs,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const origin = `http://${req.headers.host ?? `${host}:${requestedPort}`}`;
      let url: URL;
      try {
        url = new URL(req.url ?? "/", origin);
      } catch {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({ error: "BAD_REQUEST", message: "Malformed request URL or Host." }),
        );
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }

      const method = req.method ?? "GET";
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const buf = await readNodeRequestBody(
          req,
          url.pathname === "/api/import/v1" ? MAX_VAULT_ZIP_BYTES : MAX_HTTP_BODY_BYTES,
        );
        const copy = new Uint8Array(buf.byteLength);
        copy.set(buf);
        body = copy;
      }

      const webRequest = new Request(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
      const webResponse = await handleRequest(webRequest);

      res.statusCode = webResponse.status;
      webResponse.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") {
          const existing = res.getHeader("set-cookie");
          if (Array.isArray(existing)) {
            res.setHeader("set-cookie", [...existing, value]);
          } else if (typeof existing === "string") {
            res.setHeader("set-cookie", [existing, value]);
          } else {
            res.setHeader("set-cookie", value);
          }
        } else {
          res.setHeader(key, value);
        }
      });

      const respBuf = Buffer.from(await webResponse.arrayBuffer());
      res.end(respBuf);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        res.statusCode = 413;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({ error: "PAYLOAD_TOO_LARGE", message: "Request body exceeds limit." }),
        );
        return;
      }
      res.statusCode = 500;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "INTERNAL_ERROR", message: "Internal server error." }));
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (err) {
    scheduler.stop();
    sqlite.close();
    throw err;
  }

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const boundHost = addr.address === "::" ? "127.0.0.1" : addr.address;

  let closed = false;
  return {
    url: `http://${boundHost}:${actualPort}`,
    host: boundHost,
    port: actualPort,
    dataDir: options.dataDir,
    sqlite,
    configStore,
    scheduler,
    fetch: handleRequest,
    async close() {
      if (closed) return;
      closed = true;
      scheduler.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      sqlite.close();
    },
  };
}
