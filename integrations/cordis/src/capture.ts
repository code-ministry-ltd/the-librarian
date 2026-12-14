// In-process `session/event` automatic transcript capture for Cordis harnesses
// (Aeven and DeepSeek Harness) — The Librarian 2.0.
//
// Listens to the append-only session event stream, captures prose turns,
// failure-aware ~2 KB tool breadcrumbs, compaction markers, and token usage,
// redacts secrets client-side, honours `.librarianignore`, strips all prose/
// tool-calls/project/real session_id client-side in private mode (shipping only
// anonymous SHA-256 `usage[]` unless disabled by org policy), drops rewound
// events on `session/rewind`, and ships idempotent deltas with explicit `turn.seq`
// to `POST /transcript` on `turn/end`. Never throws into the host's event loop.

import {
  buildV2Deltas,
  createPrivateTracker,
  deriveProject as sharedDeriveProject,
  formatToolBreadcrumb,
  isProjectIgnored,
  sanitizeArgs,
  type CapturedTurnInput,
  type CapturedUsageInput,
} from "./capture-helpers.mjs";
import type { RuntimeConfig } from "./config.js";
import { postTranscript } from "./http.js";
import { scanPrivateMarker, type PrivateModeRegistry } from "./private-mode.js";
import type { CordisContentBlock, CordisSession, CordisSessionEvent } from "./types.js";

const MAX_TRACKED_SESSIONS = 500;

type BufferedEventItem =
  | { readonly kind: "turn"; readonly eventSeq: number; readonly turn: CapturedTurnInput }
  | { readonly kind: "usage"; readonly eventSeq: number; readonly usage: CapturedUsageInput };

interface PendingToolCall {
  readonly eventSeq: number;
  readonly name: string;
  readonly args: unknown;
  readonly ts?: string | undefined;
}

interface SessionCaptureState {
  nextSeq: number;
  turnSeq: number;
  everPosted: boolean;
  turnStartPrivate: boolean;
  pending: BufferedEventItem[];
  pendingTools: Map<string, PendingToolCall>;
  usageCounter: number;
  project: string | null;
  cwd: string | undefined;
  ignored: boolean;
  chain: Promise<void>;
}

/**
 * Extract plain prose text from a Cordis message's content blocks,
 * dropping thinking/reasoning, images, and files.
 */
export function extractProse(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const lines: string[] = [];
  for (const item of content as readonly CordisContentBlock[]) {
    if (item && typeof item === "object" && item.type === "text" && typeof item.text === "string") {
      const trimmed = item.text.trim();
      if (trimmed) lines.push(trimmed);
    }
  }
  return lines.join("\n").trim();
}

export function deriveProject(cwd: string | undefined): string | null {
  return sharedDeriveProject(cwd);
}

function sessionCwd(session: CordisSession): string | undefined {
  return session.header?.cwd ?? session.meta?.cwd ?? session.cwd;
}

function isoTimestamp(ms: number | undefined): string | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return undefined;
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

function extractResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const block of value) {
      if (
        block &&
        typeof block === "object" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      }
    }
    return parts.join("\n");
  }
  if (value && typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return "";
    }
  }
  return "";
}

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

function extractUsageFromObject(raw: unknown, id: string, ts?: string): CapturedUsageInput | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const u = (obj.usage && typeof obj.usage === "object" ? obj.usage : obj) as Record<
    string,
    unknown
  >;
  const promptDetails = (
    u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
      ? u.prompt_tokens_details
      : {}
  ) as Record<string, unknown>;
  const completionDetails = (
    u.completion_tokens_details && typeof u.completion_tokens_details === "object"
      ? u.completion_tokens_details
      : {}
  ) as Record<string, unknown>;

  const cacheRead = nonNegInt(
    u.cache_read ??
      u.cache_read_input_tokens ??
      u.cacheReadInputTokens ??
      u.cached_tokens ??
      promptDetails.cached_tokens ??
      u.prompt_cache_hit_tokens ??
      u.cacheRead,
  );
  const cacheWrite = nonNegInt(
    u.cache_write ?? u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? u.cacheWrite,
  );

  let inputUncached: number;
  if (typeof u.input_uncached === "number") {
    inputUncached = nonNegInt(u.input_uncached);
  } else if (typeof u.prompt_cache_miss_tokens === "number") {
    inputUncached = nonNegInt(u.prompt_cache_miss_tokens);
  } else if (typeof u.prompt_tokens === "number") {
    inputUncached = Math.max(0, nonNegInt(u.prompt_tokens) - cacheRead);
  } else {
    inputUncached = nonNegInt(u.input_tokens ?? u.inputTokens ?? u.input);
  }

  const output = nonNegInt(u.output ?? u.output_tokens ?? u.outputTokens ?? u.completion_tokens);
  const reasoning = nonNegInt(
    u.reasoning ?? u.reasoning_tokens ?? completionDetails.reasoning_tokens,
  );

  if (
    inputUncached === 0 &&
    cacheRead === 0 &&
    cacheWrite === 0 &&
    output === 0 &&
    reasoning === 0
  ) {
    return null;
  }

  const model =
    typeof obj.model === "string" && obj.model.trim()
      ? obj.model.trim()
      : typeof u.model === "string" && u.model.trim()
        ? u.model.trim()
        : "unknown";
  const provider =
    typeof obj.provider === "string" && obj.provider.trim()
      ? obj.provider.trim()
      : typeof u.provider === "string" && u.provider.trim()
        ? u.provider.trim()
        : undefined;
  const costRaw =
    typeof obj.cost_usd === "number"
      ? obj.cost_usd
      : typeof u.cost_usd === "number"
        ? u.cost_usd
        : typeof u.cost === "number"
          ? u.cost
          : undefined;

  return {
    id,
    model,
    ...(provider ? { provider } : {}),
    input_uncached: inputUncached,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    reasoning,
    ...(typeof costRaw === "number" && Number.isFinite(costRaw) && costRaw >= 0
      ? { cost_usd: costRaw }
      : {}),
    ...(ts ? { ts } : {}),
  };
}

interface CaptureController {
  onSessionEvent(session: CordisSession, event: CordisSessionEvent): void;
  onSessionDisposed(session: CordisSession): void;
  dispose(): void;
}

export function createCaptureController(
  runtime: RuntimeConfig,
  privateMode: PrivateModeRegistry,
  isPrivateModeAllowed: () => boolean = () => runtime.allowPrivateMode,
  fetchImpl: typeof fetch = fetch,
): CaptureController {
  const sessions = new Map<string, SessionCaptureState>();
  let disposed = false;

  const effectiveAllowPrivateMode = (): boolean =>
    runtime.allowPrivateMode && isPrivateModeAllowed();

  const checkIgnored = (cwd: string | undefined): boolean => {
    if (!cwd) return false;
    try {
      return isProjectIgnored(cwd);
    } catch {
      return false;
    }
  };

  const getOrCreate = (session: CordisSession): SessionCaptureState => {
    const existing = sessions.get(session.id);
    const cwd = sessionCwd(session);
    if (existing) {
      if (cwd && cwd !== existing.cwd) {
        existing.cwd = cwd;
        existing.ignored = checkIgnored(cwd);
        existing.project = deriveProject(cwd);
      } else if (!existing.project && cwd) {
        existing.project = deriveProject(cwd);
      }
      return existing;
    }
    if (sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    const created: SessionCaptureState = {
      nextSeq: 1,
      turnSeq: 0,
      everPosted: false,
      turnStartPrivate: effectiveAllowPrivateMode() && privateMode.isPrivate(session.id),
      pending: [],
      pendingTools: new Map(),
      usageCounter: 0,
      project: deriveProject(cwd),
      cwd,
      ignored: checkIgnored(cwd),
      chain: Promise.resolve(),
    };
    sessions.set(session.id, created);
    return created;
  };

  const flushItems = (
    state: SessionCaptureState,
    sessionId: string,
    items: readonly BufferedEventItem[],
    startPrivate: boolean,
    ended: boolean,
  ): void => {
    if (
      disposed ||
      state.ignored ||
      !runtime.configured ||
      !runtime.autoSave ||
      !runtime.origin ||
      !runtime.token
    ) {
      return;
    }

    const allowPrivate = effectiveAllowPrivateMode();
    const tracker = createPrivateTracker({
      startPrivate: allowPrivate ? startPrivate : false,
      startTurnSeq: state.turnSeq,
      allowPrivateMode: allowPrivate,
    });

    for (const entry of items) {
      if (entry.kind === "turn") {
        tracker.observeTurn(entry.turn);
      } else {
        tracker.observeUsage(entry.usage);
      }
    }

    const tracked = tracker.result();
    if (allowPrivate) {
      privateMode.set(sessionId, tracked.endPrivate);
    }

    const built = buildV2Deltas({
      convId: sessionId,
      harness: runtime.harness,
      seq: state.nextSeq,
      project: state.project,
      machine: runtime.machine,
      ended,
      hasPriorPublic: state.everPosted,
      publicTurns: tracked.publicTurns,
      publicUsage: tracked.publicUsage,
      privateUsage: tracked.privateUsage,
    });

    const payloads = [built.publicPayload, built.privateUsagePayload].filter(
      (p): p is NonNullable<typeof p> => p !== null,
    );
    if (payloads.length === 0) return;

    state.nextSeq += 1;
    state.turnSeq = tracked.endTurnSeq;

    const origin = runtime.origin;
    const token = runtime.token;
    const publicPayload = built.publicPayload;

    state.chain = state.chain
      .then(async () => {
        if (disposed) return;
        for (const payload of payloads) {
          const res = await postTranscript(origin, token, payload, runtime.timeoutMs, fetchImpl);
          if (res.ok && publicPayload !== null && payload === publicPayload) {
            state.everPosted = true;
          }
        }
      })
      .catch(() => {
        // Fail-soft: never surface an unhandled rejection from background capture.
      });
  };

  const observeToolBlocks = (
    state: SessionCaptureState,
    eventSeq: number,
    content: unknown,
    ts: string | undefined,
  ): void => {
    if (!Array.isArray(content)) return;
    for (const raw of content as readonly Record<string, unknown>[]) {
      if (!raw || typeof raw !== "object") continue;
      if (raw.type === "tool_use" || raw.type === "tool_call" || raw.type === "toolCall") {
        const id =
          typeof raw.id === "string" ? raw.id : typeof raw.call_id === "string" ? raw.call_id : "";
        const name = typeof raw.name === "string" ? raw.name : "tool";
        const args = sanitizeArgs(raw.input ?? raw.arguments ?? {});
        if (id) {
          state.pendingTools.set(id, { eventSeq, name, args, ts });
        } else {
          const bc = formatToolBreadcrumb({ toolName: name, args, ok: true });
          state.pending.push({
            kind: "turn",
            eventSeq,
            turn: {
              role: "tool",
              text: bc.text,
              tool_name: bc.toolName,
              tool_ok: bc.toolOk,
              ...(ts ? { ts } : {}),
            },
          });
        }
      } else if (raw.type === "tool_result" || raw.type === "toolResult") {
        const id =
          typeof raw.tool_use_id === "string"
            ? raw.tool_use_id
            : typeof raw.tool_call_id === "string"
              ? raw.tool_call_id
              : typeof raw.id === "string"
                ? raw.id
                : "";
        const pending = id ? state.pendingTools.get(id) : undefined;
        if (id) state.pendingTools.delete(id);
        const isErr = Boolean(raw.is_error ?? raw.isError ?? raw.error);
        const output = extractResultText(raw.content ?? raw.output ?? raw.error);
        const bc = formatToolBreadcrumb({
          toolName: pending?.name ?? (typeof raw.name === "string" ? raw.name : "tool"),
          args: pending?.args ?? {},
          ok: !isErr,
          ...(isErr ? { error: output } : { output }),
        });
        state.pending.push({
          kind: "turn",
          eventSeq,
          turn: {
            role: "tool",
            text: bc.text,
            tool_name: bc.toolName,
            tool_ok: bc.toolOk,
            ...(ts ? { ts } : {}),
          },
        });
      }
    }
  };

  const onSessionEvent = (session: CordisSession, event: CordisSessionEvent): void => {
    try {
      if (disposed || !session?.id || !event?.type) return;
      const state = getOrCreate(session);
      const seq = typeof event.seq === "number" ? event.seq : 0;
      const ts = isoTimestamp(event.time);

      if (event.type === "turn/start") {
        state.pending = [];
        state.pendingTools.clear();
        state.turnStartPrivate = effectiveAllowPrivateMode() && privateMode.isPrivate(session.id);
        return;
      }

      if (event.type === "session/rewind") {
        const data = event.data as { seq?: unknown } | undefined;
        const rewindSeq = typeof data?.seq === "number" ? data.seq : -1;
        if (rewindSeq >= 0) {
          state.pending = state.pending.filter((entry) => entry.eventSeq < rewindSeq);
          for (const [id, pending] of state.pendingTools.entries()) {
            if (pending.eventSeq >= rewindSeq) state.pendingTools.delete(id);
          }
        }
        return;
      }

      if (event.type === "session/compact" || event.type === "compaction") {
        const data = event.data as { summary?: unknown; text?: unknown } | undefined;
        const summary =
          typeof data?.summary === "string"
            ? data.summary
            : typeof data?.text === "string"
              ? data.text
              : "Context compacted.";
        state.pending.push({
          kind: "turn",
          eventSeq: seq,
          turn: {
            role: "compaction",
            text: summary.trim() || "Context compacted.",
            ...(ts ? { ts } : {}),
          },
        });
        return;
      }

      if (event.type === "user/message") {
        const msg = event.data as
          { content?: unknown; source?: { kind?: string } | undefined } | undefined;
        const text = extractProse(msg?.content);
        observeToolBlocks(state, seq, msg?.content, ts);
        const kind = msg?.source?.kind;
        // Skip synthetic plugin/tool injections from captured prose turns,
        // while honouring any private-mode marker they carry.
        if (kind !== undefined && kind !== "user") {
          if (text && effectiveAllowPrivateMode()) {
            const marker = scanPrivateMarker(text);
            if (marker === "on") {
              privateMode.set(session.id, true);
              state.pending.push({
                kind: "turn",
                eventSeq: seq,
                turn: { role: "user", text },
              });
            } else if (marker === "off") {
              privateMode.set(session.id, false);
              state.pending.push({
                kind: "turn",
                eventSeq: seq,
                turn: { role: "user", text },
              });
            }
          }
          return;
        }
        if (!text) return;
        state.pending.push({
          kind: "turn",
          eventSeq: seq,
          turn: { role: "user", text, ...(ts ? { ts } : {}) },
        });
        return;
      }

      if (event.type === "assistant/message") {
        const data = event.data as
          | {
              message?: {
                content?: unknown;
                usage?: unknown;
                model?: unknown;
                provider?: unknown;
              };
              usage?: unknown;
              model?: unknown;
              provider?: unknown;
            }
          | undefined;
        const text = extractProse(data?.message?.content);
        if (text) {
          state.pending.push({
            kind: "turn",
            eventSeq: seq,
            turn: { role: "assistant", text, ...(ts ? { ts } : {}) },
          });
        }
        observeToolBlocks(state, seq, data?.message?.content, ts);
        const usageId = `${session.id}:${seq}:${++state.usageCounter}`;
        const usage =
          extractUsageFromObject(data?.message, usageId, ts) ??
          extractUsageFromObject(data, usageId, ts);
        if (usage) {
          state.pending.push({ kind: "usage", eventSeq: seq, usage });
        }
        return;
      }

      if (event.type === "tool/result") {
        const data = event.data as Record<string, unknown> | undefined;
        if (!data) return;
        const id =
          typeof data.tool_use_id === "string"
            ? data.tool_use_id
            : typeof data.tool_call_id === "string"
              ? data.tool_call_id
              : typeof data.id === "string"
                ? data.id
                : "";
        const pending = id ? state.pendingTools.get(id) : undefined;
        if (id) state.pendingTools.delete(id);
        const isErr = Boolean(data.is_error ?? data.isError ?? data.error);
        const output = extractResultText(data.content ?? data.output ?? data.error);
        const bc = formatToolBreadcrumb({
          toolName: pending?.name ?? (typeof data.name === "string" ? data.name : "tool"),
          args: pending?.args ?? {},
          ok: !isErr,
          ...(isErr ? { error: output } : { output }),
        });
        state.pending.push({
          kind: "turn",
          eventSeq: seq,
          turn: {
            role: "tool",
            text: bc.text,
            tool_name: bc.toolName,
            tool_ok: bc.toolOk,
            ...(ts ? { ts } : {}),
          },
        });
        return;
      }

      if (event.type === "turn/end") {
        const usageId = `${session.id}:${seq}:${++state.usageCounter}`;
        const usage = extractUsageFromObject(event.data, usageId, ts);
        if (usage) {
          state.pending.push({ kind: "usage", eventSeq: seq, usage });
        }
        // Flush any unpaired tool calls as ok breadcrumbs at turn end.
        for (const pending of state.pendingTools.values()) {
          const bc = formatToolBreadcrumb({
            toolName: pending.name,
            args: pending.args,
            ok: true,
          });
          state.pending.push({
            kind: "turn",
            eventSeq: pending.eventSeq,
            turn: {
              role: "tool",
              text: bc.text,
              tool_name: bc.toolName,
              tool_ok: bc.toolOk,
              ...(pending.ts ? { ts: pending.ts } : {}),
            },
          });
        }
        state.pendingTools.clear();
        state.pending.sort((a, b) => a.eventSeq - b.eventSeq);

        const items = state.pending;
        const startPrivate =
          effectiveAllowPrivateMode() &&
          (state.turnStartPrivate || privateMode.isPrivate(session.id));
        state.pending = [];
        state.turnStartPrivate = effectiveAllowPrivateMode() && privateMode.isPrivate(session.id);

        if (items.length === 0) return;
        flushItems(state, session.id, items, startPrivate, false);
      }
    } catch {
      // Fail-soft: never throw out of a host session/event listener.
    }
  };

  const onSessionDisposed = (session: CordisSession): void => {
    try {
      if (!session?.id) return;
      const state = sessions.get(session.id);
      const isPrivate = effectiveAllowPrivateMode() && privateMode.isPrivate(session.id);
      if (state && state.everPosted && !isPrivate) {
        flushItems(state, session.id, [], false, true);
      }
      sessions.delete(session.id);
      privateMode.delete(session.id);
    } catch {
      // Fail-soft.
    }
  };

  const dispose = (): void => {
    disposed = true;
    sessions.clear();
  };

  return { onSessionEvent, onSessionDisposed, dispose };
}
