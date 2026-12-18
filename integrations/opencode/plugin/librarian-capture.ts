// The Librarian 2.0 — OpenCode auto-capture + Primer delivery plugin.
//
// Thin shell over the zero-dependency `.mjs` modules under `./lib/`.
// Serializes per-session capture calls so concurrent `chat.message` and
// `session.idle` events never race on the in-memory cursor.

import type { Plugin } from "@opencode-ai/plugin";
import { runCapture } from "./lib/capture.mjs";
import { makeCursorStore } from "./lib/cursor.mjs";
import { makePrimerInjector } from "./lib/primer-inject.mjs";
import { isSessionEndEvent, readSessionMessages } from "./lib/runtime.mjs";

export const LibrarianCapture: Plugin = async ({ client, directory }) => {
  const cursorStore = makeCursorStore();
  const primer = makePrimerInjector({ env: process.env });
  const inFlightBySession = new Map<string, Promise<void>>();

  function captureSerialized(sessionID: string, ended: boolean): Promise<void> {
    if (!sessionID) return Promise.resolve();
    const prev = inFlightBySession.get(sessionID) ?? Promise.resolve();
    const next = prev
      .catch(() => {
        // Ignore prior failure; keep chain alive.
      })
      .then(async () => {
        try {
          const [messages, serverAllowPrivateMode] = await Promise.all([
            readSessionMessages(client, sessionID),
            primer.allowPrivateMode(),
          ]);
          await runCapture(
            {
              sessionID,
              messages,
              env: process.env,
              ended,
              directory,
              serverAllowPrivateMode,
            },
            { store: cursorStore },
          );
        } catch {
          // Fail-soft: capture errors must never surface to the user or block turns.
        }
      });

    inFlightBySession.set(sessionID, next);
    void next.finally(() => {
      if (inFlightBySession.get(sessionID) === next) {
        inFlightBySession.delete(sessionID);
      }
    });
    return next;
  }

  return {
    "shell.env": async (input, output) => {
      if (input.sessionID) output.env.LIBRARIAN_OPENCODE_SESSION_ID = input.sessionID;
    },
    "chat.message": async (input) => {
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : "";
      await captureSerialized(sessionID, false);
    },

    "experimental.chat.system.transform": async (input, output) => {
      try {
        const text = await primer.systemFor(input?.sessionID);
        if (text && Array.isArray(output?.system)) output.system.push(text);
      } catch {
        // Fail-soft: proceed without primer if unreachable.
      }
    },

    event: async ({ event }) => {
      try {
        const props = (event as { properties?: { sessionID?: string } })?.properties;
        const sessionID = typeof props?.sessionID === "string" ? props.sessionID : "";
        if (sessionID && isSessionEndEvent(event, sessionID)) {
          await captureSerialized(sessionID, true);
        }
      } catch {
        // Fail-soft.
      }
    },
  };
};

export default LibrarianCapture;
