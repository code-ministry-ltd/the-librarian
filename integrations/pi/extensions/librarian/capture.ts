// Pi v2 capture orchestrator & `agent_end` hook wiring (fail-soft, testable).

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildV2Deltas,
  createPrivateTracker,
  privacyHistory,
  defaultStateDir,
  deriveProject,
  deriveServerUrl,
  isProjectIgnored,
  loadSettings,
  postDelta,
  readServerPolicy,
  resolveAllowPrivateMode,
  type LibrarianSettings,
  type PostDeltaAck,
} from "./capture-helpers.mjs";
import { pruneOldState, readCaptureState, writeCaptureState } from "./capture-state.js";
import { extractPiEvents, HARNESS } from "./transcript-capture.js";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type CaptureLogger = (message: string) => void;

interface CaptureDeps {
  dataDir: string;
  /** This machine's settings; read from client.json when omitted. */
  settings?: LibrarianSettings | undefined;
  post?: typeof postDelta | undefined;
  log?: CaptureLogger | undefined;
}

interface CaptureInput {
  convId: string;
  messages: unknown[];
  env: Record<string, string | undefined>;
  cwd?: string | null | undefined;
  ended?: boolean | undefined;
}

interface CaptureResult {
  posted: boolean;
  skipped?: string | undefined;
  ack?: PostDeltaAck | undefined;
}

/** 2.x's own state folder for Pi (never 1.x's `~/.librarian/pi-extension-data`). */
export function resolveDataDir(env: Record<string, string | undefined>): string {
  return defaultStateDir(env, "pi");
}

export async function runCapture(input: CaptureInput, deps: CaptureDeps): Promise<CaptureResult> {
  const post = deps.post ?? postDelta;
  const log: CaptureLogger = typeof deps.log === "function" ? deps.log : () => {};
  const dataDir = deps.dataDir;
  const env = input.env ?? {};

  const settings = deps.settings ?? loadSettings(env);
  if (!settings.autoSave) {
    return { posted: false, skipped: "auto-save-off" };
  }

  try {
    const convId = input.convId;
    if (!convId) {
      log("skip: no stable conv_id (getSessionId() empty)");
      return { posted: false, skipped: "no-conv-id" };
    }

    pruneOldState(dataDir, PRUNE_MAX_AGE_MS, convId);

    if (isProjectIgnored(input.cwd, env)) {
      return { posted: false, skipped: "ignored-project" };
    }

    const url = deriveServerUrl(settings.mcpUrl, "/transcript");
    const token = settings.token;
    if (!url || !token) {
      log("skip: no Librarian server configured in client.json");
      return { posted: false, skipped: "not-configured" };
    }

    const prior = readCaptureState(dataDir, convId);
    const nextSeq = prior.seq + 1;
    const events = extractPiEvents(input.messages, { convId, deltaSeq: nextSeq });

    const serverPolicy = readServerPolicy(dataDir);
    const allowPrivateMode = resolveAllowPrivateMode(settings, serverPolicy.allowPrivateMode);
    const tracker = createPrivateTracker({
      liveCaptureSince: settings.liveCaptureSince,
      history: privacyHistory(env, "pi", convId),
      startPrivate: prior.private,
      startTurnSeq: prior.turnSeq,
      allowPrivateMode,
    });
    for (const ev of events) {
      if (ev.kind === "turn") tracker.observeTurn(ev.turn);
      else tracker.observeUsage(ev.usage);
    }
    const { publicTurns, publicUsage, privateUsage, endPrivate, endTurnSeq } = tracker.result();

    const project = deriveProject(input.cwd);
    const machine = settings.machine;
    const ended = input.ended === true && !endPrivate;

    const { publicPayload, privateUsagePayload } = buildV2Deltas({
      convId,
      harness: HARNESS,
      seq: nextSeq,
      project,
      machine,
      ended,
      hasPriorPublic: prior.hasPublic,
      publicTurns,
      publicUsage,
      privateUsage,
    });

    if (!publicPayload && !privateUsagePayload) {
      writeCaptureState(dataDir, convId, {
        seq: prior.seq,
        turnSeq: endTurnSeq,
        private: endPrivate,
        hasPublic: prior.hasPublic,
      });
      return { posted: false, skipped: "no-new-turns" };
    }

    const persistPrivateFailClosed = (): void => {
      // Fail closed on privacy: Pi's agent_end only passes the current turn's
      // messages. Preserve privacy across delivery failures on the
      // next turn. Even if the usage POST fails transiently, persist `private: true`
      // so subsequent private turns can never upload in plaintext.
      if (allowPrivateMode && endPrivate && !prior.private) {
        writeCaptureState(dataDir, convId, {
          seq: prior.seq,
          turnSeq: prior.turnSeq,
          private: true,
          hasPublic: prior.hasPublic,
        });
      }
    };

    let lastAck: PostDeltaAck | undefined;
    for (const payload of [publicPayload, privateUsagePayload]) {
      if (!payload) continue;
      let ack: PostDeltaAck;
      try {
        ack = await post(url, payload, token);
      } catch (err) {
        log(`ship failed: ${err instanceof Error ? err.message : "network error"}`);
        persistPrivateFailClosed();
        return { posted: false, skipped: "post-failed" };
      }
      if (!ack || !ack.ok) {
        log(`ship not acked (status ${ack ? ack.status : "?"})`);
        persistPrivateFailClosed();
        return { posted: false, skipped: "not-acked", ack };
      }
      lastAck = ack;
    }

    writeCaptureState(dataDir, convId, {
      seq: nextSeq,
      turnSeq: endTurnSeq,
      private: endPrivate,
      hasPublic: prior.hasPublic || publicPayload !== null,
    });
    return { posted: true, ack: lastAck };
  } catch (err) {
    log(`unexpected capture error (fail-soft): ${err instanceof Error ? err.message : "unknown"}`);
    return { posted: false, skipped: "error" };
  }
}

export function registerCaptureHook(
  pi: ExtensionAPI,
  dataDir: string,
  settings?: LibrarianSettings,
): void {
  pi.on("session_compact", async (event, ctx) => {
    try {
      await runCapture(
        {
          convId: ctx.sessionManager.getSessionId(),
          messages: [
            { role: "compaction", timestamp: Date.parse(event.compactionEntry.timestamp) },
          ],
          env: process.env,
          cwd: ctx.cwd,
        },
        { dataDir, settings },
      );
    } catch {
      // Compaction must continue during an outage.
    }
  });
  pi.on("agent_end", async (event, ctx) => {
    try {
      const convId = ctx?.sessionManager?.getSessionId?.() ?? "";
      const cwd = (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd();
      await runCapture(
        {
          convId,
          messages: Array.isArray(event?.messages) ? event.messages : [],
          env: process.env,
          cwd,
        },
        { dataDir, settings },
      );
    } catch {
      // Fail-soft: never block Pi turns.
    }
  });
}
