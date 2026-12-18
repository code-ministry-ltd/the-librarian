// Typed HTTP client for `@the-librarian/core` + `@the-librarian/server-node` endpoints.
// Uses same-origin cookies (`credentials: "include"`) or optional injected headers for Cloud.

import type {
  ListSessionsResult,
  McpAnalyticsResult,
  ModelPrice,
  ReadSessionItemResult,
  SearchSessionsResult,
  ShelfSettings,
  UsageAnalyticsResult,
} from "@the-librarian/core";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface AuthMeResponse {
  authenticated: boolean;
  mode: "self-hosted" | "cloud";
  role?: "owner" | "admin" | "member";
  titler_configured?: boolean;
  email?: string;
}

export interface PrimerResponse {
  addendum: string;
  total_bytes: number;
  max_bytes: number;
  composed: string;
}

export interface PricingResponse {
  version: string;
  defaults: Record<string, ModelPrice>;
  overrides: Record<string, ModelPrice>;
}

export interface PublicTitlerConfigResponse {
  configured: boolean;
  base_url: string | null;
  model: string | null;
  has_api_key: boolean;
}

export interface DevicesResponse {
  devices: {
    id: string;
    label: string;
    created_at: string;
    last_used_at: string | null;
  }[];
  active_pairing_codes: number;
}

export interface PairingCodeResponse {
  code: string;
  expires_at: string;
}

export interface V1VaultImportResponse {
  imported: number;
  skipped: number;
  collections: number;
}

export interface SessionListParams {
  scope?: "documents" | undefined;
  from?: string | undefined;
  to?: string | undefined;
  project?: string | undefined;
  harness?: string | undefined;
  machine?: string | undefined;
  sort?: "newest" | "oldest" | undefined;
  has_failed_tools?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface SessionSearchParams {
  q: string;
  scope?: "all" | "turns" | "tools" | "documents" | undefined;
  mode?: "fts" | "exact" | undefined;
  project?: string | undefined;
  harness?: string | undefined;
  machine?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  tool_ok?: boolean | undefined;
  limit?: number | undefined;
}

export interface UsageParams {
  month?: string | undefined;
  project?: string | undefined;
  harness?: string | undefined;
  machine?: string | undefined;
  member_id?: string | undefined;
}

export interface McpParams {
  month?: string | undefined;
  harness?: string | undefined;
  member_id?: string | undefined;
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === "") continue;
    qs.set(k, String(v));
  }
  const str = qs.toString();
  return str ? `?${str}` : "";
}

export interface LibrarianApiClient {
  getAuthMe: () => Promise<AuthMeResponse>;
  loginWithToken: (token: string) => Promise<{ authenticated: boolean }>;
  logout: () => Promise<void>;
  listSessions: (params?: SessionListParams) => Promise<ListSessionsResult>;
  searchSessions: (params: SessionSearchParams) => Promise<SearchSessionsResult>;
  readSession: (
    sessionId: string,
    opts?: { mode?: "window" | "resume"; from_seq?: number; to_seq?: number },
  ) => Promise<ReadSessionItemResult>;
  deleteSession: (sessionId: string) => Promise<{ deleted: boolean }>;
  titleSession: (
    sessionId: string,
  ) => Promise<{ title: string; summary: string | null; source: "llm" | "fallback" }>;
  getUsageAnalytics: (params?: UsageParams) => Promise<UsageAnalyticsResult>;
  getMcpAnalytics: (params?: McpParams) => Promise<McpAnalyticsResult>;
  getPrimer: () => Promise<PrimerResponse>;
  savePrimer: (addendum: string) => Promise<PrimerResponse>;
  getPricing: () => Promise<PricingResponse>;
  savePricing: (overrides: Record<string, ModelPrice>) => Promise<PricingResponse>;
  getSettings: () => Promise<ShelfSettings>;
  saveSettings: (patch: Partial<ShelfSettings>) => Promise<ShelfSettings>;
  getTitlerConfig: () => Promise<PublicTitlerConfigResponse>;
  saveTitlerConfig: (payload: {
    base_url?: string;
    model?: string;
    api_key?: string;
    clear?: boolean;
  }) => Promise<PublicTitlerConfigResponse>;
  getDevices: () => Promise<DevicesResponse>;
  createPairingCode: () => Promise<PairingCodeResponse>;
  revokeDevice: (deviceId: string) => Promise<{ revoked: boolean }>;
  importV1Vault: (zip: Blob) => Promise<V1VaultImportResponse>;
  exportUrl: (format: "sqlite" | "jsonl") => string;
}

export function createLibrarianApiClient(
  options: {
    baseUrl?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
  } = {},
): LibrarianApiClient {
  const baseUrl = (options.baseUrl ?? "").replace(/(^|[^/])\/+$/, "$1");
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    const res = await fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers,
      credentials: "include",
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const errObj =
        parsed && typeof parsed === "object"
          ? (parsed as { error?: unknown; message?: unknown })
          : {};
      throw new ApiError(
        res.status,
        typeof errObj.error === "string" ? errObj.error : `HTTP_${res.status}`,
        typeof errObj.message === "string" ? errObj.message : `Request failed (${res.status}).`,
      );
    }
    return parsed as T;
  }

  return {
    getAuthMe: () => requestJson<AuthMeResponse>("/api/auth/me"),
    loginWithToken: (token) =>
      requestJson<{ authenticated: boolean }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    logout: async () => {
      await requestJson("/api/auth/logout", { method: "POST" });
    },
    listSessions: (params = {}) =>
      requestJson<ListSessionsResult>(
        `/api/sessions${buildQuery({
          scope: params.scope,
          from: params.from,
          to: params.to,
          project: params.project,
          harness: params.harness,
          machine: params.machine,
          sort: params.sort,
          has_failed_tools: params.has_failed_tools,
          limit: params.limit ?? 50,
          offset: params.offset,
        })}`,
      ),
    searchSessions: (params) =>
      requestJson<SearchSessionsResult>(
        `/api/sessions/search${buildQuery({
          q: params.q,
          scope: params.scope,
          mode: params.mode,
          project: params.project,
          harness: params.harness,
          machine: params.machine,
          from: params.from,
          to: params.to,
          tool_ok: params.tool_ok,
          limit: params.limit ?? 30,
        })}`,
      ),
    readSession: (sessionId, opts = {}) =>
      requestJson<ReadSessionItemResult>(
        `/api/sessions/${encodeURIComponent(sessionId)}${buildQuery({
          mode: opts.mode,
          from_seq: opts.from_seq,
          to_seq: opts.to_seq,
        })}`,
      ),
    deleteSession: (sessionId) =>
      requestJson<{ deleted: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      }),
    titleSession: (sessionId) =>
      requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/title`, {
        method: "POST",
      }),
    getUsageAnalytics: (params = {}) =>
      requestJson<UsageAnalyticsResult>(
        `/api/analytics/usage${buildQuery({
          month: params.month,
          project: params.project,
          harness: params.harness,
          machine: params.machine,
          member_id: params.member_id,
        })}`,
      ),
    getMcpAnalytics: (params = {}) =>
      requestJson<McpAnalyticsResult>(
        `/api/analytics/mcp${buildQuery({
          month: params.month,
          harness: params.harness,
          member_id: params.member_id,
        })}`,
      ),
    getPrimer: () => requestJson<PrimerResponse>("/api/primer"),
    savePrimer: (addendum) =>
      requestJson<PrimerResponse>("/api/primer", {
        method: "PUT",
        body: JSON.stringify({ addendum }),
      }),
    getPricing: () => requestJson<PricingResponse>("/api/pricing"),
    savePricing: (overrides) =>
      requestJson<PricingResponse>("/api/pricing", {
        method: "PUT",
        body: JSON.stringify({ overrides }),
      }),
    getSettings: () => requestJson<ShelfSettings>("/api/settings"),
    saveSettings: (patch) =>
      requestJson<ShelfSettings>("/api/settings", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    getTitlerConfig: () => requestJson<PublicTitlerConfigResponse>("/api/config/titler"),
    saveTitlerConfig: (payload) =>
      requestJson<PublicTitlerConfigResponse>("/api/config/titler", {
        method: "PUT",
        body: JSON.stringify(payload),
      }),
    getDevices: () => requestJson<DevicesResponse>("/api/devices"),
    createPairingCode: () =>
      requestJson<PairingCodeResponse>("/api/pairing/code", { method: "POST" }),
    revokeDevice: (deviceId) =>
      requestJson<{ revoked: boolean }>(`/api/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      }),
    importV1Vault: (zip) =>
      requestJson<V1VaultImportResponse>("/api/import/v1", {
        method: "POST",
        headers: { "content-type": "application/zip" },
        body: zip,
      }),
    exportUrl: (format) => `${baseUrl}/api/export/${format}`,
  };
}
