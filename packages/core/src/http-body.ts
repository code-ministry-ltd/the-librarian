// Streaming UTF-8 body reader with strict byte cap (pure Web-Standard Fetch API).
// Prevents unbounded memory buffering on chunked requests without `Content-Length`.

export const MAX_JSON_BODY_BYTES = 64 * 1024; // 64 KiB for MCP & settings/primer/pricing JSON

export class BodyTooLargeError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number, message?: string) {
    super(message ?? `Request body exceeds ${maxBytes}-byte limit.`);
    this.name = "BodyTooLargeError";
    this.maxBytes = maxBytes;
  }
}

/**
 * Read a Fetch `Request` body as bytes while enforcing a hard byte limit
 * during streaming (works identically on Node and Cloudflare `workerd`).
 */
export async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(request, maxBytes));
}

export async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
  }

  if (!request.body) {
    return new Uint8Array();
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancel errors after rejecting oversized body.
        }
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array();
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
