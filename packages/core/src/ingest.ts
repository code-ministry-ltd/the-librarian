// Lossless, idempotent transcript & token-usage ingestion + hard-delete (spec §4, §5.2, §7.1, §8.3).
//
// Pure Web-Standard TypeScript (zero `node:*` imports), running identically on
// Node (`node:sqlite`) and Cloudflare Durable Object SQLite (`workerd`).

import type { SqlDb } from "./db/types.js";
import { canonicalizeModel } from "./model-pricing.js";
import { redactSecrets } from "./redact.js";

export const MAX_TURNS_PER_DELTA = 500;
export const MAX_USAGE_PER_DELTA = 500;
/** Legacy beta.1 truncation boundary. Kept for older clients. */
export const MAX_TURN_TEXT_CHARS = 256_000;
export const MAX_FIRST_PROMPT_CHARS = 200;

export const PRIVATE_ON_MARKER = "[librarian:private=on]";
export const PRIVATE_OFF_MARKER = "[librarian:private=off]";

export type TurnRole = "user" | "assistant" | "tool" | "compaction";
export type SessionSource = "live" | "import" | "v1_import";

const VALID_ROLES = new Set<string>(["user", "assistant", "tool", "compaction"]);
const VALID_SOURCES = new Set<string>(["live", "import", "v1_import"]);
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

export class IngestValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "IngestValidationError";
    this.code = code;
  }
}

export interface TranscriptTurnInput {
  seq?: number | undefined;
  role: TurnRole;
  text: string;
  ts?: string | undefined;
  tool_name?: string | null | undefined;
  tool_ok?: boolean | 0 | 1 | null | undefined;
}

export interface UsageEventInput {
  id: string;
  ts?: string | undefined;
  model: string;
  provider?: string | null | undefined;
  is_private?: boolean | undefined;
  input_uncached?: number | undefined;
  cache_read?: number | undefined;
  cache_write?: number | undefined;
  output?: number | undefined;
  reasoning?: number | undefined;
  cost_usd?: number | null | undefined;
}

export interface TranscriptDeltaInput {
  /** Session ID (required for non-private content; omitted/null for anonymous private-mode usage). */
  conv_id?: string | null | undefined;
  harness: string;
  seq?: number | undefined;
  project?: string | null | undefined;
  machine?: string | null | undefined;
  /** Title the harness's own transcript gives the session. Clients omit it once a session has been private. */
  title?: string | null | undefined;
  member_id?: string | null | undefined;
  source?: SessionSource | undefined;
  is_private?: boolean | undefined;
  ended?: boolean | undefined;
  turns?: readonly TranscriptTurnInput[] | undefined;
  usage?: readonly UsageEventInput[] | undefined;
}

export interface IngestOptions {
  /** Complete import, or one that cannot safely overwrite an existing archive. */
  snapshot?: "replace" | "create";
  /** Server-side precondition captured before the first segment. */
  expectedRevision?: string | null;
  assembled?: boolean;
  /** Authoritative member ID from `AuthContext` (overrides payload `member_id` when set). */
  memberId?: string | null | undefined;
  /** Org policy toggle; when `false`, explicitly flagged turns still count toward capture. */
  allowPrivateMode?: boolean | undefined;
  /** Deterministic UTC ISO timestamp override for testing. */
  nowIso?: string | undefined;
}

export interface IngestResult {
  sessionId: string | null;
  turnsInserted: number;
  turnsDeduplicated: number;
  droppedPrivateTurns: number;
  usageInserted: number;
  usageDeduplicated: number;
  redactedSecrets: number;
  ended: boolean;
}

export interface DeleteSessionResult {
  deleted: boolean;
  turnsDeleted: number;
  usageEventsDeleted: number;
}

interface PreparedTurn {
  explicitSeq: number | null;
  role: TurnRole;
  ts: string;
  text: string;
  toolName: string | null;
  toolOk: number | null;
}

interface PreparedUsage {
  id: string;
  isPrivate: 0 | 1;
  ts: string;
  day: string;
  month: string;
  provider: string | null;
  modelRaw: string;
  model: string;
  inputUncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  costUsd: number | null;
}

interface SessionRow {
  id: string;
  member_id: string | null;
  started_at: string;
  ended_at: string | null;
  last_seq: number;
  last_compaction_seq: number | null;
  first_prompt: string | null;
  [key: string]: unknown;
}

interface AggregatedUsageBucket {
  day: string;
  member_id: string;
  harness: string;
  model: string;
  project: string;
  machine: string;
  call_count: number;
  input_uncached: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  cost_usd_exact: number;
  [key: string]: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

function nonNegFloatOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function normalizeIsoTimestamp(ts: string | undefined, fallbackIso: string): string {
  if (typeof ts === "string") {
    const trimmed = ts.trim();
    if (ISO_DATE_PREFIX_RE.test(trimmed) && !Number.isNaN(Date.parse(trimmed))) {
      return new Date(trimmed).toISOString();
    }
  }
  return fallbackIso;
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toHeadline(redactedText: string): string | null {
  const collapsed = redactedText.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= MAX_FIRST_PROMPT_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_FIRST_PROMPT_CHARS - 1).trimEnd()}…`;
}

/** Claude Code records slash and shell commands as tagged user turns. They only name a session if they carry a request. */
function deriveFirstPrompt(redactedUserText: string): string | null {
  if (!/^\s*<(?:command-|local-command-|bash-)/.test(redactedUserText)) {
    return toHeadline(redactedUserText);
  }
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(redactedUserText)?.[1]?.trim();
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(redactedUserText)?.[1]?.trim();
  return args ? toHeadline(`${name ?? ""} ${args}`) : null;
}

function normalizeToolOk(value: unknown, role: TurnRole): number | null {
  if (role !== "tool") return null;
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  return null;
}

function prepareTurns(
  rawTurns: readonly unknown[],
  deltaIsPrivate: boolean,
  nowIso: string,
): { preparedTurns: PreparedTurn[]; droppedPrivateTurns: number; redactedSecrets: number } {
  if (deltaIsPrivate) {
    return { preparedTurns: [], droppedPrivateTurns: rawTurns.length, redactedSecrets: 0 };
  }

  const preparedTurns: PreparedTurn[] = [];

  let redactedSecrets = 0;

  for (const rawItem of rawTurns) {
    if (!isPlainObject(rawItem)) {
      throw new IngestValidationError("INVALID_TURN", "Each turn entry must be an object.");
    }
    const role = rawItem.role;
    if (typeof role !== "string" || !VALID_ROLES.has(role)) {
      throw new IngestValidationError("INVALID_TURN_ROLE", `Invalid turn role '${String(role)}'.`);
    }
    const text = rawItem.text;
    if (typeof text !== "string") {
      throw new IngestValidationError("INVALID_TURN_TEXT", "Turn text must be a string.");
    }

    let explicitSeq: number | null = null;
    if (rawItem.seq !== undefined) {
      if (
        typeof rawItem.seq !== "number" ||
        !Number.isSafeInteger(rawItem.seq) ||
        rawItem.seq < 1
      ) {
        throw new IngestValidationError(
          "INVALID_TURN_SEQ",
          "Turn seq must be a positive safe integer when provided.",
        );
      }
      explicitSeq = rawItem.seq;
    }

    const redaction = redactSecrets(text);
    redactedSecrets += redaction.count;

    const typedRole = role as TurnRole;
    preparedTurns.push({
      explicitSeq,
      role: typedRole,
      ts: normalizeIsoTimestamp(typeof rawItem.ts === "string" ? rawItem.ts : undefined, nowIso),
      text: redaction.redacted,
      toolName: typedRole === "tool" ? normalizeOptionalString(rawItem.tool_name) : null,
      toolOk: normalizeToolOk(rawItem.tool_ok, typedRole),
    });
  }

  return { preparedTurns, droppedPrivateTurns: 0, redactedSecrets };
}

function prepareUsage(
  rawUsage: readonly unknown[],
  deltaIsPrivate: boolean,
  allowPrivateMode: boolean,

  nowIso: string,
): PreparedUsage[] {
  const prepared: PreparedUsage[] = [];
  for (const rawItem of rawUsage) {
    if (!isPlainObject(rawItem)) {
      throw new IngestValidationError("INVALID_USAGE", "Each usage entry must be an object.");
    }
    const id = typeof rawItem.id === "string" ? rawItem.id.trim() : "";
    if (!id) {
      throw new IngestValidationError("INVALID_USAGE_ID", "Usage event requires a non-empty id.");
    }
    const modelRaw = typeof rawItem.model === "string" ? rawItem.model.trim() : "";
    if (!modelRaw) {
      throw new IngestValidationError(
        "INVALID_USAGE_MODEL",
        "Usage event requires a non-empty model.",
      );
    }
    const ts = normalizeIsoTimestamp(
      typeof rawItem.ts === "string" ? rawItem.ts : undefined,
      nowIso,
    );
    const eventPrivate: 0 | 1 =
      deltaIsPrivate || (allowPrivateMode && rawItem.is_private === true) ? 1 : 0;

    prepared.push({
      id,
      isPrivate: eventPrivate,
      ts,
      day: ts.slice(0, 10),
      month: ts.slice(0, 7),
      provider: normalizeOptionalString(rawItem.provider),
      modelRaw,
      model: canonicalizeModel(modelRaw),
      inputUncached: nonNegInt(rawItem.input_uncached),
      cacheRead: nonNegInt(rawItem.cache_read),
      cacheWrite: nonNegInt(rawItem.cache_write),
      output: nonNegInt(rawItem.output),
      reasoning: nonNegInt(rawItem.reasoning),
      costUsd: nonNegFloatOrNull(rawItem.cost_usd),
    });
  }
  return prepared;
}

function upsertSessionAndTurns(
  db: SqlDb,
  params: {
    sessionId: string;
    memberId: string | null;
    harness: string;
    project: string | null;
    machine: string | null;
    title: string | null;
    source: SessionSource;
    ended: boolean;
    deltaSeq: number | null;
    allowCreate: boolean;
    nowIso: string;
    preparedTurns: readonly PreparedTurn[];
    preparedUsage: readonly PreparedUsage[];
  },
): { sessionTouched: boolean; turnsInserted: number; turnsDeduplicated: number } {
  const existing = db.exec<SessionRow>(
    `SELECT id, member_id, started_at, ended_at, last_seq, last_compaction_seq, first_prompt
     FROM sessions WHERE id = ?`,
    [params.sessionId],
  ).rows[0];

  // Neither anonymous nor authenticated callers may claim sessions from the other.
  if (existing && (existing.member_id === null) !== (params.memberId === null)) {
    throw new IngestValidationError("SESSION_MEMBER_MISMATCH", "Session owner mismatch.");
  }
  if (!existing && !params.allowCreate) {
    // Bare `ended: true` pings for private/non-existent sessions must never create phantom rows.
    return { sessionTouched: false, turnsInserted: 0, turnsDeduplicated: 0 };
  }

  if (
    existing &&
    existing.member_id !== null &&
    params.memberId !== null &&
    existing.member_id !== params.memberId
  ) {
    throw new IngestValidationError(
      "SESSION_MEMBER_MISMATCH",
      "Cannot append to a session owned by a different member.",
    );
  }

  let earliestTs = existing?.started_at ?? null;
  for (const t of params.preparedTurns) {
    if (!earliestTs || t.ts < earliestTs) earliestTs = t.ts;
  }
  for (const u of params.preparedUsage) {
    if (u.isPrivate === 0 && (!earliestTs || u.ts < earliestTs)) earliestTs = u.ts;
  }
  const startedAt = earliestTs ?? params.nowIso;

  let firstPrompt = existing?.first_prompt ?? null;
  let nextSeq = existing?.last_seq ?? 0;
  let lastCompactionSeq = existing?.last_compaction_seq ?? null;

  if (!existing) {
    db.exec(
      `INSERT INTO sessions (
         id, member_id, harness, project, machine, started_at, ended_at,
         last_seq, last_compaction_seq, turn_count, first_prompt, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?)`,
      [
        params.sessionId,
        params.memberId,
        params.harness,
        params.project,
        params.machine,
        startedAt,
        params.ended ? params.nowIso : null,
        params.source,
      ],
    );
  }

  let turnsInserted = 0;
  let turnsDeduplicated = 0;
  for (const turn of params.preparedTurns) {
    const seq = turn.explicitSeq ?? nextSeq + 1;
    if (seq > nextSeq) nextSeq = seq;

    const inserted = db.exec<{ id: number }>(
      `INSERT OR IGNORE INTO turns (session_id, seq, role, ts, text, tool_name, tool_ok)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      [params.sessionId, seq, turn.role, turn.ts, turn.text, turn.toolName, turn.toolOk],
    ).rows;

    if (inserted.length > 0) {
      turnsInserted += 1;
      if (!firstPrompt && turn.role === "user") {
        firstPrompt = deriveFirstPrompt(turn.text);
      }
      if (turn.role === "compaction") {
        if (lastCompactionSeq === null || seq > lastCompactionSeq) {
          lastCompactionSeq = seq;
        }
      }
    } else {
      turnsDeduplicated += 1;
    }
  }

  const effectiveSeq =
    params.deltaSeq !== null && params.deltaSeq > nextSeq ? params.deltaSeq : nextSeq;
  const turnCount =
    db.exec<{ cnt: number }>(`SELECT count(*) AS cnt FROM turns WHERE session_id = ?`, [
      params.sessionId,
    ]).rows[0]?.cnt ?? 0;

  // Preserve an already-recorded `ended_at` on idempotent replays.
  const endedAtToSet = params.ended ? (existing?.ended_at ?? params.nowIso) : null;

  db.exec(
    `UPDATE sessions SET
       member_id           = COALESCE(member_id, ?),
       project             = COALESCE(project, ?),
       machine             = COALESCE(?, machine),
       started_at          = ?,
       ended_at            = COALESCE(ended_at, ?),
       last_seq            = MAX(last_seq, ?),
       last_compaction_seq = COALESCE(?, last_compaction_seq),
       turn_count          = ?,
       first_prompt        = COALESCE(first_prompt, ?),
       title               = COALESCE(?, title)
     WHERE id = ?`,
    [
      params.memberId,
      params.project,
      params.machine,
      startedAt,
      endedAtToSet,
      effectiveSeq,
      lastCompactionSeq,
      turnCount,
      firstPrompt,
      params.title,
      params.sessionId,
    ],
  );

  return { sessionTouched: true, turnsInserted, turnsDeduplicated };
}

function upsertUsageEvents(
  db: SqlDb,
  params: {
    sessionId: string | null;
    memberId: string | null;
    harness: string;
    project: string | null;
    machine: string | null;
    preparedUsage: readonly PreparedUsage[];
  },
): { usageInserted: number; usageDeduplicated: number } {
  let usageInserted = 0;
  let usageDeduplicated = 0;
  const buckets = new Map<
    string,
    {
      sample: PreparedUsage;
      project: string;
      count: number;
      input: number;
      read: number;
      write: number;
      output: number;
      reasoning: number;
      cost: number;
    }
  >();

  for (const u of params.preparedUsage) {
    const eventSessionId = u.isPrivate === 1 ? null : params.sessionId;
    const eventProject = u.isPrivate === 1 ? null : params.project;

    const inserted = db.exec<{ id: string }>(
      `INSERT OR IGNORE INTO usage_events (
         id, session_id, member_id, is_private, ts, day, month,
         harness, provider, model_raw, model, project, machine,
         input_uncached, cache_read, cache_write, output, reasoning, cost_usd
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      [
        u.id,
        eventSessionId,
        params.memberId,
        u.isPrivate,
        u.ts,
        u.day,
        u.month,
        params.harness,
        u.provider,
        u.modelRaw,
        u.model,
        eventProject,
        params.machine,
        u.inputUncached,
        u.cacheRead,
        u.cacheWrite,
        u.output,
        u.reasoning,
        u.costUsd,
      ],
    ).rows;

    if (inserted.length === 0) {
      usageDeduplicated += 1;
      continue;
    }

    usageInserted += 1;
    const project = eventProject ?? "";
    const key = JSON.stringify([u.day, u.model, project]);
    const bucket = buckets.get(key) ?? {
      sample: u,
      project,
      count: 0,
      input: 0,
      read: 0,
      write: 0,
      output: 0,
      reasoning: 0,
      cost: 0,
    };
    bucket.count += 1;
    bucket.input += u.inputUncached;
    bucket.read += u.cacheRead;
    bucket.write += u.cacheWrite;
    bucket.output += u.output;
    bucket.reasoning += u.reasoning;
    bucket.cost += u.costUsd ?? 0;
    buckets.set(key, bucket);
  }

  for (const bucket of buckets.values()) {
    const u = bucket.sample;
    db.exec(
      `INSERT INTO usage_daily (
         day, month, member_id, harness, model, project, machine,
         call_count, input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (day, member_id, harness, model, project, machine) DO UPDATE SET
         call_count = call_count + excluded.call_count,
         input_uncached = input_uncached + excluded.input_uncached,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         output = output + excluded.output,
         reasoning = reasoning + excluded.reasoning,
         cost_usd_exact = cost_usd_exact + excluded.cost_usd_exact`,
      [
        u.day,
        u.month,
        params.memberId ?? "",
        params.harness,
        u.model,
        bucket.project,
        params.machine ?? "",
        bucket.count,
        bucket.input,
        bucket.read,
        bucket.write,
        bucket.output,
        bucket.reasoning,
        bucket.cost,
      ],
    );
  }

  return { usageInserted, usageDeduplicated };
}

/**
 * Atomically ingest a transcript delta (verbatim turns, failure-aware tool breadcrumbs,
 * compaction markers, and/or token usage events) with:
 * - defense-in-depth `redactSecrets()` over every stored turn & `first_prompt` (before truncation)
 * - server-side private-mode backstop (drops private turns; stores private `usage[]`
 *   anonymously with `is_private = 1`, `session_id = NULL`, `project = NULL`)
 * - cross-member ownership protection on existing sessions
 * - idempotent deduplication on `turns(session_id, seq)` and `usage_events(id)`
 * - atomic `usage_daily` rollup increments (never double-counted on retries).
 */
export function ingestTranscriptDelta(
  db: SqlDb,
  delta: TranscriptDeltaInput,
  options: IngestOptions = {},
): IngestResult {
  if (!isPlainObject(delta)) {
    throw new IngestValidationError("INVALID_DELTA", "Transcript delta must be an object.");
  }

  const nowIso = normalizeIsoTimestamp(options.nowIso, new Date().toISOString());
  const allowPrivateMode = options.allowPrivateMode !== false;

  const harness = typeof delta.harness === "string" ? delta.harness.trim().toLowerCase() : "";
  if (!harness) {
    throw new IngestValidationError(
      "INVALID_HARNESS",
      "Transcript delta requires a non-empty harness.",
    );
  }

  if (delta.turns !== undefined && !Array.isArray(delta.turns)) {
    throw new IngestValidationError("INVALID_TURNS", "turns must be an array when provided.");
  }
  if (delta.usage !== undefined && !Array.isArray(delta.usage)) {
    throw new IngestValidationError("INVALID_USAGE", "usage must be an array when provided.");
  }
  const rawTurns: readonly unknown[] = delta.turns ?? [];
  const rawUsage: readonly unknown[] = delta.usage ?? [];

  if (!options.assembled && !options.snapshot && rawTurns.length > MAX_TURNS_PER_DELTA) {
    throw new IngestValidationError(
      "DELTA_TOO_LARGE",
      `Too many turns in single delta (max ${MAX_TURNS_PER_DELTA}).`,
    );
  }
  if (!options.assembled && !options.snapshot && rawUsage.length > MAX_USAGE_PER_DELTA) {
    throw new IngestValidationError(
      "DELTA_TOO_LARGE",
      `Too many usage events in single delta (max ${MAX_USAGE_PER_DELTA}).`,
    );
  }

  let deltaSeq: number | null = null;
  if (delta.seq !== undefined) {
    if (typeof delta.seq !== "number" || !Number.isSafeInteger(delta.seq) || delta.seq < 0) {
      throw new IngestValidationError(
        "INVALID_DELTA_SEQ",
        "Delta seq must be a non-negative safe integer when provided.",
      );
    }
    deltaSeq = delta.seq;
  }

  const source: SessionSource =
    delta.source && VALID_SOURCES.has(delta.source) ? delta.source : "live";
  const memberId =
    options.memberId !== undefined
      ? normalizeOptionalString(options.memberId)
      : normalizeOptionalString(delta.member_id);
  const machine = normalizeOptionalString(delta.machine);

  const deltaIsPrivate =
    delta.is_private === true &&
    (allowPrivateMode || (!normalizeOptionalString(delta.conv_id) && rawTurns.length === 0));
  const sessionId = deltaIsPrivate ? null : normalizeOptionalString(delta.conv_id);
  if (sessionId?.startsWith("v1-vault:")) {
    throw new IngestValidationError(
      "RESERVED_CONV_ID",
      "That ID is reserved for imported documents.",
    );
  }
  const project = deltaIsPrivate ? null : normalizeOptionalString(delta.project);
  const title = toHeadline(redactSecrets(normalizeOptionalString(delta.title) ?? "").redacted);

  const { preparedTurns, droppedPrivateTurns, redactedSecrets } = prepareTurns(
    rawTurns,
    deltaIsPrivate,
    nowIso,
  );
  const preparedUsage = prepareUsage(
    rawUsage,
    deltaIsPrivate,
    allowPrivateMode,

    nowIso,
  );

  const hasNonPrivateUsage = preparedUsage.some((u) => u.isPrivate === 0);
  const hasPublicPayload = preparedTurns.length > 0 || hasNonPrivateUsage;

  if (!deltaIsPrivate && hasPublicPayload && !sessionId) {
    throw new IngestValidationError(
      "MISSING_CONV_ID",
      "conv_id is required for non-private transcript turns or non-private usage events.",
    );
  }

  const shouldTouchSession =
    !deltaIsPrivate && sessionId !== null && (hasPublicPayload || delta.ended === true);

  let sessionTouched = false;
  let turnsInserted = 0;
  let turnsDeduplicated = 0;
  let usageInserted = 0;
  let usageDeduplicated = 0;

  db.transaction(() => {
    const revision =
      sessionId && (options.snapshot || options.expectedRevision !== undefined)
        ? sessionRevision(db, sessionId)
        : null;
    if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
      throw new IngestValidationError("STALE_SNAPSHOT", "Session changed during transfer.");
    }
    if (options.snapshot) {
      if (
        !sessionId ||
        source !== "import" ||
        !delta.ended ||
        !hasPublicPayload ||
        droppedPrivateTurns ||
        preparedUsage.some((u) => u.isPrivate) ||
        preparedTurns.some((t, i) => t.explicitSeq !== i + 1)
      ) {
        throw new IngestValidationError(
          "INVALID_SNAPSHOT",
          "Expected a complete ordered public session.",
        );
      }

      const existing = db.exec<SessionRow>("SELECT * FROM sessions WHERE id=?", [sessionId])
        .rows[0];
      if (existing) {
        if (existing.member_id !== memberId || existing.harness !== harness) {
          throw new IngestValidationError(
            "SESSION_MEMBER_MISMATCH",
            "Session owner or harness mismatch.",
          );
        }
        if (options.snapshot === "create") return;
        if (new Set(preparedUsage.map((u) => u.id)).size !== preparedUsage.length) {
          throw new IngestValidationError("SNAPSHOT_CONFLICT", "Duplicate usage identity.");
        }
        if (
          revision?.startsWith("live:") &&
          Date.parse(nowIso) - Number(revision.split(":")[1]) < 300000
        ) {
          throw new IngestValidationError(
            "ACTIVE_SESSION",
            "Retry after live capture has settled.",
          );
        }
        // Receipt times are never evidence that a snapshot is newer. For comparison
        // only, an omitted source timestamp can match the prior row's clock.
        const undated =
          preparedTurns.some((_, i) => !normalizeIsoTimestamp(delta.turns?.[i]?.ts, "")) ||
          preparedUsage.some((_, i) => !normalizeIsoTimestamp(delta.usage?.[i]?.ts, ""));
        if (
          matchesSnapshot(db, sessionId, preparedTurns, preparedUsage, delta) &&
          existing.project === project &&
          existing.machine === machine
        ) {
          sessionTouched = true;
          turnsDeduplicated = preparedTurns.length;
          usageDeduplicated = preparedUsage.length;
          if (title) db.exec("UPDATE sessions SET title = ? WHERE id = ?", [title, sessionId]);
          return;
        }
        if (undated)
          throw new IngestValidationError(
            "STALE_SNAPSHOT",
            "Changed history lacks source timestamps.",
          );
        deleteSessionInTransaction(db, sessionId);
      }
    }
    if (shouldTouchSession && sessionId) {
      const sRes = upsertSessionAndTurns(db, {
        sessionId,
        memberId,
        harness,
        project,
        machine,
        title,
        source,
        ended: delta.ended === true,
        deltaSeq,
        allowCreate: hasPublicPayload,
        nowIso,
        preparedTurns,
        preparedUsage,
      });
      sessionTouched = sRes.sessionTouched;
      turnsInserted = sRes.turnsInserted;
      turnsDeduplicated = sRes.turnsDeduplicated;
    }

    const uRes = upsertUsageEvents(db, {
      sessionId: sessionTouched ? sessionId : null,
      memberId,
      harness,
      project,
      machine,
      preparedUsage,
    });
    usageInserted = uRes.usageInserted;
    usageDeduplicated = uRes.usageDeduplicated;
    if (options.snapshot && (usageDeduplicated || turnsDeduplicated)) {
      throw new IngestValidationError("SNAPSHOT_CONFLICT", "Duplicate turn or usage identity.");
    }
    if (sessionTouched && sessionId) {
      const state = source === "live" && !delta.ended ? "live" : "idle";
      db.exec("INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)", [
        "revision:" + sessionId,
        state + ":" + Date.parse(nowIso) + ":" + crypto.randomUUID(),
      ]);
    }
  });

  return {
    sessionId: sessionTouched ? sessionId : null,
    turnsInserted,
    turnsDeduplicated,
    droppedPrivateTurns,
    usageInserted,
    usageDeduplicated,
    redactedSecrets,
    ended: delta.ended === true,
  };
}

/**
 * Hard-delete a session and all of its turns, FTS5 index entries (via trigger),
 * and linked `usage_events` (via `ON DELETE CASCADE`), decrementing `usage_daily`
 * atomically via a single grouped aggregation so daily rollups stay consistent.
 * Anonymous private-mode `usage_events` (`session_id IS NULL`) are never touched.
 */
export function deleteSession(db: SqlDb, sessionId: string): DeleteSessionResult {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return { deleted: false, turnsDeleted: 0, usageEventsDeleted: 0 };
  }

  return db.transaction(() => deleteSessionInTransaction(db, trimmed));
}

function deleteSessionInTransaction(db: SqlDb, trimmed: string): DeleteSessionResult {
  const existing = db.exec<{ id: string }>(`SELECT id FROM sessions WHERE id = ?`, [trimmed])
    .rows[0];
  if (!existing) {
    return { deleted: false, turnsDeleted: 0, usageEventsDeleted: 0 };
  }

  const turnsDeleted =
    db.exec<{ cnt: number }>(`SELECT count(*) AS cnt FROM turns WHERE session_id = ?`, [trimmed])
      .rows[0]?.cnt ?? 0;

  const aggregatedBuckets = db.exec<AggregatedUsageBucket>(
    `SELECT
         day,
         COALESCE(member_id, '') AS member_id,
         harness,
         model,
         COALESCE(project, '') AS project,
         COALESCE(machine, '') AS machine,
         COUNT(*) AS call_count,
         SUM(input_uncached) AS input_uncached,
         SUM(cache_read) AS cache_read,
         SUM(cache_write) AS cache_write,
         SUM(output) AS output,
         SUM(reasoning) AS reasoning,
         SUM(COALESCE(cost_usd, 0)) AS cost_usd_exact
       FROM usage_events
       WHERE session_id = ?
       GROUP BY day, COALESCE(member_id, ''), harness, model, COALESCE(project, ''), COALESCE(machine, '')`,
    [trimmed],
  ).rows;

  let usageEventsDeleted = 0;
  for (const bucket of aggregatedBuckets) {
    usageEventsDeleted += bucket.call_count;
    db.exec(
      `UPDATE usage_daily SET
           call_count     = MAX(0, call_count - ?),
           input_uncached = MAX(0, input_uncached - ?),
           cache_read     = MAX(0, cache_read - ?),
           cache_write    = MAX(0, cache_write - ?),
           output         = MAX(0, output - ?),
           reasoning      = MAX(0, reasoning - ?),
           cost_usd_exact = MAX(0, cost_usd_exact - ?)
         WHERE day = ? AND member_id = ? AND harness = ? AND model = ? AND project = ? AND machine = ?`,
      [
        bucket.call_count,
        bucket.input_uncached,
        bucket.cache_read,
        bucket.cache_write,
        bucket.output,
        bucket.reasoning,
        bucket.cost_usd_exact,
        bucket.day,
        bucket.member_id,
        bucket.harness,
        bucket.model,
        bucket.project,
        bucket.machine,
      ],
    );

    db.exec(
      `DELETE FROM usage_daily
         WHERE day = ? AND member_id = ? AND harness = ? AND model = ? AND project = ? AND machine = ?
           AND call_count <= 0`,
      [bucket.day, bucket.member_id, bucket.harness, bucket.model, bucket.project, bucket.machine],
    );
  }

  // `ON DELETE CASCADE` removes `turns` (firing `turns_ad` to clean `turns_fts`)
  // and all linked `usage_events` atomically.
  db.exec("DELETE FROM meta WHERE key=?", ["revision:" + trimmed]);
  db.exec(`DELETE FROM sessions WHERE id = ?`, [trimmed]);

  return {
    deleted: true,
    turnsDeleted,
    usageEventsDeleted,
  };
}

export function sessionRevision(db: SqlDb, id: string): string | null {
  return (
    db.exec<{ value: string }>("SELECT value FROM meta WHERE key=?", ["revision:" + id]).rows[0]
      ?.value ?? null
  );
}

// Compare the stored payload directly. Server-generated titles and transport fields
// are intentionally absent. Preserve actual accounting when a reader lacks it.
function matchesSnapshot(
  db: SqlDb,
  id: string,
  turns: PreparedTurn[],
  usage: PreparedUsage[],
  delta: TranscriptDeltaInput,
): boolean {
  const stored = db.exec(
    "SELECT seq,role,ts,text,tool_name,tool_ok FROM turns WHERE session_id=? ORDER BY seq",
    [id],
  ).rows;
  const prior = db.exec<PreparedUsage & Record<string, unknown>>(
    `SELECT id,is_private AS isPrivate,ts,day,month,provider,model_raw AS modelRaw,model,
      input_uncached AS inputUncached,cache_read AS cacheRead,cache_write AS cacheWrite,
      output,reasoning,cost_usd AS costUsd FROM usage_events WHERE session_id=?`,
    [id],
  ).rows;
  const byId = new Map(prior.map((row) => [row.id, row]));
  for (const [i, turn] of turns.entries()) {
    const priorTs = stored[i]?.ts;
    if (typeof priorTs === "string" && !normalizeIsoTimestamp(delta.turns?.[i]?.ts, ""))
      turn.ts = priorTs;
  }
  for (const [i, item] of usage.entries()) {
    const row = byId.get(item.id);
    if (row && !normalizeIsoTimestamp(delta.usage?.[i]?.ts, "")) {
      item.ts = row.ts;
      item.day = row.day;
      item.month = row.month;
    }
  }
  const newestStored = stored.reduce(
    (latest, row) => (typeof row.ts === "string" && row.ts > latest ? row.ts : latest),
    "",
  );
  if (newestStored && !turns.some((t) => t.ts >= newestStored)) {
    throw new IngestValidationError("STALE_SNAPSHOT", "History ends before the last stored turn.");
  }
  // A source with no per-call usage must not silently erase measured spend.
  if (!usage.length) {
    for (const row of prior) usage.push(row);
  }
  for (const item of usage) item.costUsd ??= byId.get(item.id)?.costUsd ?? null;
  const incoming = new Set(usage.map((u) => u.id));
  if (prior.some((row) => row.costUsd !== null && !incoming.has(row.id))) {
    throw new IngestValidationError("SNAPSHOT_CONFLICT", "History would discard exact usage.");
  }
  return (
    stored.length === turns.length &&
    turns.every((t, i) => {
      const row = stored[i]!;
      return (
        row.seq === t.explicitSeq &&
        row.role === t.role &&
        row.ts === t.ts &&
        row.text === t.text &&
        row.tool_name === t.toolName &&
        row.tool_ok === t.toolOk
      );
    }) &&
    prior.length === usage.length &&
    usage.every((u) => {
      const row = byId.get(u.id);
      return row && Object.entries(u).every(([k, v]) => row[k] === v);
    })
  );
}
