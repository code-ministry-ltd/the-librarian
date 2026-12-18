import { runCapture } from "./lib/capture.mjs";
import { makeCursorStore } from "./lib/cursor.mjs";
import { makePrimerInjector } from "./lib/primer-inject.mjs";
import { readV2SessionMessages } from "./lib/runtime.mjs";

const completedEvents = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];

// OpenCode 2.x accepts the definition returned by Plugin.define, an identity
// function. A plain object lets the installer ship the plugin without an SDK.
export default {
  id: "librarian-capture",
  async setup(ctx) {
    const store = makeCursorStore();
    const primer = makePrimerInjector();
    await primer.allowPrivateMode();
    await ctx.session.hook("context", async ({ sessionID, system }) => {
      const text = await primer.systemFor(sessionID);
      if (text) system.push({ type: "text", text });
    });
    const controller = new AbortController();
    const capture = async () => {
      for await (const { data } of ctx.event.subscribe({
        types: completedEvents,
        signal: controller.signal,
      })) {
        try {
          const { sessionID } = data;
          const session = await ctx.session.get({ sessionID });
          if (session.location.directory !== ctx.location.directory) continue;
          const messages = await readV2SessionMessages(ctx.session, sessionID);
          await runCapture(
            {
              sessionID,
              messages,
              ended: true,
              directory: session.location.directory,
              serverAllowPrivateMode: await primer.allowPrivateMode(),
            },
            { store },
          );
        } catch {
          // An unavailable session or server must not interrupt OpenCode.
        }
      }
    };
    void capture().catch(() => {});
    return () => controller.abort();
  },
};
