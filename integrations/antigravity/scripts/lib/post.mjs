// Antigravity `Stop` adapter — POST-URL derivation and network ship.
// Auth goes in the Authorization header only, with `redirect: "error"` so a 3xx
// can never bounce credentials cross-origin.

/**
 * Derive `<origin>/transcript` from `LIBRARIAN_MCP_URL`, or null if unusable.
 *
 * @param {string|undefined} mcpUrl
 * @returns {string|null}
 */
export function deriveTranscriptUrl(mcpUrl) {
  if (!mcpUrl || typeof mcpUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return `${parsed.origin}/transcript`;
}

/**
 * POST a delta payload to `/transcript`. Returns `{ ok, status, buffered? }` on
 * HTTP responses and rejects on transport errors/timeouts so callers hold cursor.
 *
 * @param {string} url
 * @param {unknown} payload
 * @param {string} token
 * @returns {Promise<{ok:boolean, status:number, buffered?:number}>}
 */
export async function postDelta(url, payload, token) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: controller.signal,
    });
    let buffered;
    try {
      const json = await response.json();
      if (json && typeof json === "object" && typeof json.buffered === "number") {
        buffered = json.buffered;
      }
    } catch {
      // Non-JSON / empty body — HTTP status alone decides ok/not-ok.
    }
    return { ok: response.ok, status: response.status, buffered };
  } finally {
    clearTimeout(timer);
  }
}
