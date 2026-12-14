// Pi v2 capture orchestrator & `agent_end` hook wiring (fail-soft, testable).

import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildV2Deltas,
  createPrivateTracker,
  deriveMachine,
  deriveProject,
  deriveServerUrl,
  isAutoSaveOff,
  isProjectIgnored,
  postDelta,
  readServerPolicy,
  resolveAllowPrivateMode,
  type PostDeltaAck,
} from "./capture-helpers.mjs";
import { pruneOldState, readCaptureState, writeCaptureState } from "./capture-state.js";
import { extractPiEvents, HARNESS } from "./transcript-capture.js";

const PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type CaptureLogger = (message: string) => void;

interface CaptureDeps {
  dataDir: string;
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

export function resolveDataDir(env: Record<string, string | undefined>): string {
  const explicit = env.LIBRARIAN_PI_DATA;
  if (explicit && explicit.trim()) return explicit;
  const home = env.HOME || env.USERPROFILE || ".";
  return path.join(home, ".librarian", "pi-extension-data");
}

export async function runCapture(input: CaptureInput, deps: CaptureDeps): Promise<CaptureResult> {
  const post = deps.post ?? postDelta;
  const log: CaptureLogger = typeof deps.log === "function" ? deps.log : () => {};
  const dataDir = deps.dataDir;
  const env = input.env ?? {};

  if (isAutoSaveOff(env)) {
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

    const url = deriveServerUrl(env.LIBRARIAN_MCP_URL, "/transcript");
    const token = env.LIBRARIAN_AGENT_TOKEN?.trim();
    if (!url || !token) {
      log("skip: LIBRARIAN_MCP_URL / LIBRARIAN_AGENT_TOKEN not set");
      return { posted: false, skipped: "not-configured" };
    }

    const prior = readCaptureState(dataDir, convId);
    const nextSeq = prior.seq + 1;
    const events = extractPiEvents(input.messages, { convId, deltaSeq: nextSeq });

    const serverPolicy = readServerPolicy(dataDir);
    const allowPrivateMode = resolveAllowPrivateMode(env, serverPolicy.allowPrivateMode);
    const tracker = createPrivateTracker({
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
    const machine = deriveMachine(env);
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
      // messages, so a `[librarian:private=on]` marker will NOT reappear on the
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

export function registerCaptureHook(pi: ExtensionAPI, dataDir: string): void {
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
        { dataDir },
      );
    } catch {
      // Fail-soft: never block Pi turns.
    }
  });
}
