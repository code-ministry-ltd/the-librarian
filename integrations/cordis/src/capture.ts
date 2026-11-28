// In-process `session/event` automatic transcript capture for Cordis harnesses
// (Aeven and DeepSeek Harness).
//
// Listens to the append-only session event stream, keeps only prose text blocks
// from committed user/assistant messages, honours forward-only private mode
// (`[librarian:private=on|off]` and `/toggle-private`), drops rewound events on
// `session/rewind`, and ships deltas to `POST /transcript` on `turn/end`.
// Every failure path is fail-soft and never throws into the host's event loop.

import fs from "node:fs";
import path from "node:path";
import type { RuntimeConfig } from "./config.js";
import { postTranscript, type TranscriptDeltaPayload, type TranscriptTurnPayload } from "./http.js";
import { scanPrivateMarker, type PrivateModeRegistry } from "./private-mode.js";
import type { CordisContentBlock, CordisSession, CordisSessionEvent } from "./types.js";

const MAX_TRACKED_SESSIONS = 500;

interface BufferedEntry {
  readonly seq: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly ts?: string | undefined;
}

interface SessionCaptureState {
  nextSeq: number;
  everPosted: boolean;
  turnPrivate: boolean;
  pending: BufferedEntry[];
  project: string | null;
  chain: Promise<void>;
}

/**
 * Extract only plain prose text from a Cordis message's content blocks,
 * dropping thinking/reasoning, tool calls, tool results, images, and files.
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
  if (!cwd || !path.isAbsolute(cwd)) return null;
  try {
    let dir = path.resolve(cwd);
    let repoName: string | null = null;
    for (;;) {
      if (fs.existsSync(path.join(dir, ".git"))) {
        repoName = path.basename(dir);
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    const label = (repoName ?? path.basename(path.resolve(cwd))).trim().slice(0, 200);
    return label || null;
  } catch {
    return null;
  }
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

export interface CaptureController {
  onSessionEvent(session: CordisSession, event: CordisSessionEvent): void;
  onSessionDisposed(session: CordisSession): void;
  dispose(): void;
}

export function createCaptureController(
  runtime: RuntimeConfig,
  privateMode: PrivateModeRegistry,
  isJournalSupported: () => boolean,
  fetchImpl: typeof fetch = fetch,
): CaptureController {
  const sessions = new Map<string, SessionCaptureState>();
  let disposed = false;

  const getOrCreate = (session: CordisSession): SessionCaptureState => {
    const existing = sessions.get(session.id);
    if (existing) {
      if (!existing.project) existing.project = deriveProject(sessionCwd(session));
      return existing;
    }
    if (sessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest !== undefined) sessions.delete(oldest);
    }
    const created: SessionCaptureState = {
      nextSeq: 1,
      everPosted: false,
      turnPrivate: privateMode.isPrivate(session.id),
      pending: [],
      project: deriveProject(sessionCwd(session)),
      chain: Promise.resolve(),
    };
    sessions.set(session.id, created);
    return created;
  };

  const enqueuePost = (
    state: SessionCaptureState,
    sessionId: string,
    turns: readonly TranscriptTurnPayload[],
    ended?: boolean,
  ) => {
    if (disposed || !runtime.configured || !runtime.autoSave || !runtime.origin || !runtime.token) {
      return;
    }
    const origin = runtime.origin;
    const token = runtime.token;
    const seq = state.nextSeq;
    state.nextSeq += 1;

    const payload: TranscriptDeltaPayload = {
      conv_id: sessionId,
      harness: runtime.harness,
      seq,
      turns,
      ...(ended ? { ended: true } : {}),
      ...(isJournalSupported() && state.project ? { project: state.project } : {}),
    };

    state.chain = state.chain
      .then(async () => {
        if (disposed) return;
        const res = await postTranscript(origin, token, payload, runtime.timeoutMs, fetchImpl);
        if (res.ok) state.everPosted = true;
      })
      .catch(() => {
        // Fail-soft: never surface an unhandled rejection from background capture.
      });
  };

  const observeText = (sessionId: string, state: SessionCaptureState, text: string): boolean => {
    const marker = scanPrivateMarker(text);
    if (marker === "on") {
      privateMode.set(sessionId, true);
      state.turnPrivate = true;
      return true;
    }
    if (marker === "off") {
      const wasPrivate = privateMode.isPrivate(sessionId) || state.turnPrivate;
      privateMode.set(sessionId, false);
      if (wasPrivate) {
        // Do not ship the turn that transitions out of private mode; the next
        // turn resumes clean public capture.
        state.turnPrivate = true;
        return true;
      }
    }
    return privateMode.isPrivate(sessionId) || state.turnPrivate;
  };

  const onSessionEvent = (session: CordisSession, event: CordisSessionEvent): void => {
    try {
      if (disposed || !session?.id || !event?.type) return;
      const state = getOrCreate(session);
      const seq = typeof event.seq === "number" ? event.seq : 0;

      if (event.type === "turn/start") {
        state.pending = [];
        state.turnPrivate = privateMode.isPrivate(session.id);
        return;
      }

      if (event.type === "session/rewind") {
        const data = event.data as { seq?: unknown } | undefined;
        const rewindSeq = typeof data?.seq === "number" ? data.seq : -1;
        if (rewindSeq >= 0) {
          state.pending = state.pending.filter((entry) => entry.seq < rewindSeq);
        }
        return;
      }

      if (event.type === "user/message") {
        const msg = event.data as
          { content?: unknown; source?: { kind?: string } | undefined } | undefined;
        const text = extractProse(msg?.content);
        if (!text) return;
        const suppressed = observeText(session.id, state, text);
        const kind = msg?.source?.kind;
        // Skip synthetic plugin/tool injections from captured turns (their
        // private-mode markers were still observed above).
        if (kind !== undefined && kind !== "user") return;
        if (suppressed) return;
        state.pending.push({ seq, role: "user", text, ts: isoTimestamp(event.time) });
        return;
      }

      if (event.type === "assistant/message") {
        const data = event.data as { message?: { content?: unknown } } | undefined;
        const text = extractProse(data?.message?.content);
        if (!text) return;
        const suppressed = observeText(session.id, state, text);
        if (suppressed) return;
        state.pending.push({ seq, role: "assistant", text, ts: isoTimestamp(event.time) });
        return;
      }

      if (event.type === "turn/end") {
        const pending = state.pending;
        const isTurnPrivate = state.turnPrivate || privateMode.isPrivate(session.id);
        state.pending = [];
        state.turnPrivate = privateMode.isPrivate(session.id);
        if (isTurnPrivate || pending.length === 0) return;
        const turns: TranscriptTurnPayload[] = pending.map((entry) =>
          entry.ts !== undefined
            ? { role: entry.role, text: entry.text, ts: entry.ts }
            : { role: entry.role, text: entry.text },
        );
        enqueuePost(state, session.id, turns);
      }
    } catch {
      // Fail-soft: never throw out of a host session/event listener.
    }
  };

  const onSessionDisposed = (session: CordisSession): void => {
    try {
      if (!session?.id) return;
      const state = sessions.get(session.id);
      if (state && state.everPosted && !privateMode.isPrivate(session.id)) {
        enqueuePost(state, session.id, [], true);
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
