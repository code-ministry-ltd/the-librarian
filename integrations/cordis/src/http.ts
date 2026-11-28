// Fail-soft HTTP helpers for the Cordis <-> Librarian bridge.
//
// Security & privacy invariants (AGENTS.md §2):
// - Every outbound call sets `redirect: "error"` so a 3xx can never leak a
//   Bearer token cross-origin.
// - `/healthz` and `/primer.md` are unauthenticated by design and NEVER receive
//   an Authorization header.
// - Bearer tokens travel ONLY in the `authorization` request header and never
//   appear in URLs, returned error objects, or logs.
// - Every call is bounded by `timeoutMs` and fails soft (never throws).

const MAX_PRIMER_BYTES = 64 * 1024;
const MAX_JOURNAL_BYTES = 128 * 1024;

export interface HealthzStatus {
  readonly reachable: boolean;
  readonly captureEnabled: boolean;
  readonly journalSupported: boolean;
}

export interface TranscriptTurnPayload {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly ts?: string | undefined;
}

export interface TranscriptDeltaPayload {
  readonly conv_id: string;
  readonly harness: string;
  readonly seq: number;
  readonly turns: readonly TranscriptTurnPayload[];
  readonly ended?: boolean | undefined;
  readonly project?: string | undefined;
}

export interface TranscriptPostResult {
  readonly ok: boolean;
  readonly status: number;
  readonly buffered?: number | undefined;
}

/**
 * Derive `<scheme>://<host>[:<port>]` from `LIBRARIAN_MCP_URL` (typically
 * `https://host/mcp`). Accepts only `http:` and `https:`; returns `null` for
 * empty, malformed, or other schemes so callers fail soft.
 */
export function deriveServerOrigin(mcpUrl: string | undefined): string | null {
  if (!mcpUrl || typeof mcpUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.origin;
}

async function timedFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeHealthz(
  origin: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<HealthzStatus> {
  const res = await timedFetch(`${origin}/healthz`, { method: "GET" }, timeoutMs, fetchImpl);
  if (!res || !res.ok) {
    return { reachable: false, captureEnabled: false, journalSupported: false };
  }
  try {
    const body = (await res.json()) as Record<string, unknown>;
    const capture = body.capture as Record<string, unknown> | undefined;
    const captureEnabled =
      typeof capture?.enabled === "boolean"
        ? capture.enabled
        : typeof body.captureEnabled === "boolean"
          ? body.captureEnabled
          : true;
    const journalSupported = Boolean(body.journal);
    return { reachable: true, captureEnabled, journalSupported };
  } catch {
    return { reachable: true, captureEnabled: false, journalSupported: false };
  }
}

export async function fetchPrimer(
  origin: string,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await timedFetch(`${origin}/primer.md`, { method: "GET" }, timeoutMs, fetchImpl);
  if (!res || res.status !== 200) return "";
  try {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_PRIMER_BYTES) return "";
    return text.trim();
  } catch {
    return "";
  }
}

export async function fetchJournal(
  origin: string,
  token: string,
  maxChars: number,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await timedFetch(
    `${origin}/journal.md?max_chars=${Math.max(1, Math.floor(maxChars))}`,
    {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
    },
    timeoutMs,
    fetchImpl,
  );
  if (!res || res.status !== 200) return "";
  try {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_JOURNAL_BYTES) return "";
    return text.trim();
  } catch {
    return "";
  }
}

export async function postTranscript(
  origin: string,
  token: string,
  payload: TranscriptDeltaPayload,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<TranscriptPostResult> {
  const res = await timedFetch(
    `${origin}/transcript`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
    timeoutMs,
    fetchImpl,
  );
  if (!res) return { ok: false, status: 0 };
  let buffered: number | undefined;
  try {
    const json = (await res.json()) as Record<string, unknown>;
    if (typeof json.buffered === "number") buffered = json.buffered;
  } catch {
    // Non-JSON response — status alone decides ok/not-ok.
  }
  return buffered !== undefined
    ? { ok: res.ok, status: res.status, buffered }
    : { ok: res.ok, status: res.status };
}
