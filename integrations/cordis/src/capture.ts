import { createCordisDecoder } from "./cordis-events.mjs";
export { extractProse } from "./cordis-events.mjs";
// In-process `session/event` automatic transcript capture for Cordis harnesses
// (Aeven and DeepSeek Harness) — The Librarian 2.0.
//
// Listens to the append-only session event stream, captures prose turns,
// minimal tool breadcrumbs, compaction markers, and token usage,
// redacts secrets client-side, honours `.librarianignore`, strips all prose/
// tool-calls/project/real session_id client-side in private mode (shipping only
// anonymous SHA-256 `usage[]` unless disabled by org policy), drops rewound
// events on `session/rewind`, and ships idempotent deltas with explicit `turn.seq`
// to `POST /transcript` on `turn/end`. Never throws into the host's event loop.

import {
  buildV2Deltas,
  createPrivateTracker,
  deriveProject as sharedDeriveProject,
  isProjectIgnored,
  type CapturedTurnInput,
  type CapturedUsageInput,
} from "./capture-helpers.mjs";
import type { RuntimeConfig } from "./config.js";
import { postTranscript } from "./http.js";
import { type PrivateModeRegistry } from "./private-mode.js";
import type { CordisSession, CordisSessionEvent } from "./types.js";

const MAX_TRACKED_SESSIONS = 500;

type BufferedEventItem =
  | { readonly kind: "turn"; readonly eventSeq: number; readonly turn: CapturedTurnInput }
  | { readonly kind: "usage"; readonly eventSeq: number; readonly usage: CapturedUsageInput };

interface SessionCaptureState {
  nextSeq: number;
  turnSeq: number;
  everPosted: boolean;
  turnStartPrivate: boolean;
  decoder: ReturnType<typeof createCordisDecoder>;
  project: string | null;
  cwd: string | undefined;
  ignored: boolean;
  chain: Promise<void>;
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
      decoder: createCordisDecoder(session.id),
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
      convId:
        runtime.harness === "cordis" ||
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)
          ? sessionId
          : `${runtime.harness}:${runtime.machine.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown"}:${sessionId}`.slice(
              0,
              180,
            ),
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
    if (publicPayload !== null) {
      state.everPosted = true;
    }

    state.chain = state.chain
      .then(async () => {
        if (disposed) return;
        for (const payload of payloads) {
          await postTranscript(origin, token, payload, runtime.timeoutMs, fetchImpl);
        }
      })
      .catch(() => {
        // Fail-soft: never surface an unhandled rejection from background capture.
      });
  };

  const onSessionEvent = (session: CordisSession, event: CordisSessionEvent): void => {
    try {
      if (disposed || !session?.id || !event?.type) return;
      const state = getOrCreate(session);
      if (event.type === "turn/start") {
        state.turnStartPrivate = effectiveAllowPrivateMode() && privateMode.isPrivate(session.id);
      }
      state.decoder.push(event, isoTimestamp(event.time));
      if (event.type === "turn/end") {
        const items = state.decoder.finish();
        const startPrivate =
          effectiveAllowPrivateMode() &&
          (state.turnStartPrivate || privateMode.isPrivate(session.id));

        if (items.length > 0) {
          flushItems(state, session.id, items, startPrivate, false);
        }
        state.turnStartPrivate = effectiveAllowPrivateMode() && privateMode.isPrivate(session.id);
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
