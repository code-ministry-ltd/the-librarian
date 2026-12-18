// OpenCode v2 capture orchestrator (fail-soft, chunked, idempotent, testable).

import {
  buildV2Deltas,
  createPrivateTracker,
  privacyHistory,
  deriveProject,
  deriveServerUrl,
  isProjectIgnored,
  loadSettings,
  postDelta,
  resolveAllowPrivateMode,
} from "./capture-helpers.mjs";
import { makeCursorStore } from "./cursor.mjs";
import { deriveConvId, extractOpenCodeEvents } from "./transcript.mjs";

const MAX_ITEMS_PER_DELTA = 500;

function chunkArray(items, maxSize) {
  const out = [];
  for (let i = 0; i < items.length; i += maxSize) {
    out.push(items.slice(i, i + maxSize));
  }
  return out;
}

export async function runCapture(
  {
    sessionID,
    messages,
    env = process.env,
    ended = false,
    directory = null,
    serverAllowPrivateMode = true,
  },
  deps = {},
) {
  const store = deps.store ?? makeCursorStore();
  const post = deps.post ?? postDelta;

  try {
    const settings = deps.settings ?? loadSettings(env);
    if (!settings.autoSave) {
      return { posted: false, skipped: "disabled" };
    }

    const convId = deriveConvId({ sessionID });
    if (!convId) {
      return { posted: false, skipped: "no-session" };
    }

    if (isProjectIgnored(directory, env)) {
      return { posted: false, skipped: "ignored-project" };
    }

    const url = deriveServerUrl(settings.mcpUrl, "/transcript");
    const token = settings.token;
    if (!url || !token) {
      return { posted: false, skipped: "not-configured" };
    }

    const listLen = Array.isArray(messages) ? messages.length : 0;
    const rawPrior = store.read(convId);
    // Reset all per-session state if the message list shrank/rotated.
    const prior =
      rawPrior.count <= listLen ? rawPrior : { count: 0, seq: 0, turnSeq: 0, private: false };

    const { events, nextMessageIndex } = extractOpenCodeEvents(messages, {
      convId,
      fromMessageIndex: prior.count,
      ended: Boolean(ended),
    });

    const allowPrivateMode = resolveAllowPrivateMode(settings, serverAllowPrivateMode);
    const tracker = createPrivateTracker({
      liveCaptureSince: settings.liveCaptureSince,
      history: privacyHistory(env, "opencode", convId),
      startPrivate: prior.private,
      startTurnSeq: prior.turnSeq,
      allowPrivateMode,
    });
    for (const ev of events) {
      if (ev.kind === "turn") tracker.observeTurn(ev.turn);
      else if (ev.kind === "usage") tracker.observeUsage(ev.usage);
    }
    const { publicTurns, publicUsage, privateUsage, endPrivate, endTurnSeq } = tracker.result();

    const project = deriveProject(directory);
    const machine = settings.machine;
    const reachedTail = nextMessageIndex >= listLen;
    const effectiveEnded = Boolean(ended) && reachedTail && !endPrivate;

    // Chunk public turns/usage and private usage to stay within server 500-item delta caps.
    const pubTurnChunks = chunkArray(publicTurns, MAX_ITEMS_PER_DELTA);
    const pubUsageChunks = chunkArray(publicUsage, MAX_ITEMS_PER_DELTA);
    const pubBatchCount = Math.max(pubTurnChunks.length, pubUsageChunks.length);
    const privUsageChunks = chunkArray(privateUsage, MAX_ITEMS_PER_DELTA);

    const payloadsToSend = [];
    let nextSeq = prior.seq;
    let hasPriorPublic = prior.seq > 0;

    if (pubBatchCount > 0) {
      for (let i = 0; i < pubBatchCount; i++) {
        nextSeq += 1;
        const { publicPayload } = buildV2Deltas({
          convId,
          harness: "opencode",
          seq: nextSeq,
          project,
          machine,
          ended: effectiveEnded && i === pubBatchCount - 1,
          hasPriorPublic,
          publicTurns: pubTurnChunks[i] ?? [],
          publicUsage: pubUsageChunks[i] ?? [],
          privateUsage: [],
        });
        if (publicPayload) {
          payloadsToSend.push(publicPayload);
          hasPriorPublic = true;
        }
      }
    } else if (effectiveEnded && hasPriorPublic) {
      nextSeq += 1;
      const { publicPayload } = buildV2Deltas({
        convId,
        harness: "opencode",
        seq: nextSeq,
        project,
        machine,
        ended: true,
        hasPriorPublic: true,
        publicTurns: [],
        publicUsage: [],
        privateUsage: [],
      });
      if (publicPayload) payloadsToSend.push(publicPayload);
    }

    for (const privChunk of privUsageChunks) {
      const { privateUsagePayload } = buildV2Deltas({
        convId,
        harness: "opencode",
        seq: nextSeq,
        project,
        machine,
        ended: false,
        publicTurns: [],
        publicUsage: [],
        privateUsage: privChunk,
      });
      if (privateUsagePayload) payloadsToSend.push(privateUsagePayload);
    }

    if (payloadsToSend.length === 0) {
      store.write(convId, {
        count: nextMessageIndex,
        seq: prior.seq,
        turnSeq: endTurnSeq,
        private: endPrivate,
      });
      return { posted: false, skipped: "no-new-turns" };
    }

    let lastAck;
    for (const payload of payloadsToSend) {
      let ack;
      try {
        ack = await post(url, payload, token);
      } catch {
        return { posted: false, skipped: "post-failed" };
      }
      if (!ack || !ack.ok) {
        return { posted: false, skipped: "not-acked", ack };
      }
      lastAck = ack;
    }

    store.write(convId, {
      count: nextMessageIndex,
      seq: nextSeq,
      turnSeq: endTurnSeq,
      private: endPrivate,
    });
    return { posted: true, ack: lastAck };
  } catch {
    return { posted: false, skipped: "error" };
  }
}
