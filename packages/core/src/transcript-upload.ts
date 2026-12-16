import type { SqlDb } from "./db/types.js";
import {
  ingestTranscriptDelta,
  IngestValidationError,
  sessionRevision,
  type TranscriptDeltaInput,
  type IngestOptions,
} from "./ingest.js";

interface Transfer {
  expires: number;
  total: number;
  parts: string[];
  session: string | null;
  snapshot: unknown;
  revision: string | null;
}

function invalid(): never {
  throw new IngestValidationError(
    "INVALID_UPLOAD",
    "Invalid or expired upload. Restart from the first part.",
  );
}

// Keep raw fragments out of the database and exports. A restart discards partial
// uploads. Only the final response acknowledges a committed transaction.
export function createTranscriptReceiver(db: SqlDb) {
  const pending = new Map<string, Transfer>();
  return (value: unknown, options: IngestOptions) => {
    if (!value || typeof value !== "object" || !("upload" in value)) {
      return ingestTranscriptDelta(db, value as TranscriptDeltaInput, options);
    }
    const {
      upload,
      index,
      total,
      chunk,
      session = null,
      snapshot,
    } = value as Record<string, unknown>;
    if (
      typeof upload !== "string" ||
      !/^[\da-f-]{36}$/i.test(upload) ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      typeof total !== "number" ||
      !Number.isInteger(total) ||
      total > 128 ||
      total <= index ||
      typeof chunk !== "string" ||
      !chunk.length ||
      chunk.length > 250000 ||
      (snapshot !== undefined && snapshot !== "create" && snapshot !== "replace") ||
      (session !== null &&
        (typeof session !== "string" ||
          !session ||
          session.trim() !== session ||
          session.length > 4096)) ||
      (snapshot !== undefined && !session)
    )
      invalid();
    const key = JSON.stringify([options.memberId ?? null, upload]);
    const now = Date.now();
    let size = 0;
    for (const [k, t] of pending) {
      if (t.expires <= now) pending.delete(k);
      else for (const part of t.parts) size += part.length;
    }
    if (size + chunk.length > 32000000 || (index === 0 && pending.size >= 32)) {
      throw new IngestValidationError("UPLOAD_CAPACITY", "Upload capacity exceeded.");
    }
    if (index === 0 && !pending.has(key)) {
      pending.set(key, {
        expires: now + 300000,
        total,
        parts: [],
        session,
        snapshot,
        revision: session ? sessionRevision(db, session) : null,
      });
    }
    const t = pending.get(key);
    if (
      !t ||
      t.parts.length !== index ||
      total !== t.total ||
      t.session !== session ||
      t.snapshot !== snapshot
    )
      invalid();
    t.parts.push(chunk);
    if (index + 1 < total) return { pending: true };
    pending.delete(key);
    let delta: TranscriptDeltaInput;
    try {
      delta = JSON.parse(t.parts.join("")) as TranscriptDeltaInput;
    } catch {
      invalid();
    }
    if ((delta?.conv_id ?? null) !== session || (delta?.is_private === true && session !== null))
      invalid();
    return ingestTranscriptDelta(db, delta, {
      ...options,
      assembled: true,
      ...(snapshot ? { snapshot } : {}),
      ...(session ? { expectedRevision: t.revision } : {}),
    });
  };
}
