// Cordis plugin entrypoint for Aeven and DeepSeek Harness (The Librarian 2.0).
//
// Mounts optionally against whatever Cordis services the active profile provides:
// - `systemPrompt`: awareness banner and optional v2 primer (zero journal injection)
// - `commands`: `/librarian-private`
// - `session/event` & `session/disposed`: in-process fail-soft transcript + usage capture
//
// The 4 read-only MCP tools (`list_sessions`, `search_sessions`, `read_session`,
// `query_sessions`) are bridged natively by `@aeven/mcp-client` (via
// `cordis.avn.patch.yml`) or `@deepseek-ai/dsh-mcp-client` (via
// `cordis.dsh.patch.yml`), keeping zero schema duplication and zero runtime
// dependencies on harness-specific packages.

import type { Context } from "@deepseek-ai/cordis";
import { createCaptureController } from "./capture.js";
import { registerCommands } from "./commands.js";
import { Config, resolveRuntimeConfig } from "./config.js";
import {
  buildPromptState,
  cachedPolicy,
  cordisDataDir,
  registerPromptSection,
  type PromptState,
} from "./prompt.js";
import { PrivateModeRegistry } from "./private-mode.js";
import type {
  CordisCommandRuntime,
  CordisSession,
  CordisSessionEvent,
  CordisSystemPromptService,
} from "./types.js";

export {
  Config,
  resolveRuntimeConfig,
  type CordisHarnessId,
  type RuntimeConfig,
} from "./config.js";
export { createCaptureController, deriveProject, extractProse } from "./capture.js";
export { registerCommands } from "./commands.js";
export { buildPromptState, FALLBACK_PRIMER, registerPromptSection } from "./prompt.js";
export { PrivateModeRegistry } from "./private-mode.js";
export type * from "./types.js";

export const name = "the-librarian";

interface CordisDynamicContext {
  inject(deps: readonly string[], callback: (ctx: Record<string, unknown>) => void): unknown;
  on(event: string, listener: (...args: unknown[]) => void): () => void;
  effect(callback: () => () => void): () => void;
}

export function apply(ctx: Context, rawConfig: Partial<Config> = {}): void {
  const parsed = Config(rawConfig);
  const runtime = resolveRuntimeConfig(parsed);
  const privateMode = new PrivateModeRegistry(runtime.harness);
  const host = ctx as unknown as CordisDynamicContext;

  const dataDir = cordisDataDir();
  let promptState: PromptState = {
    health: { reachable: false, captureEnabled: false },
    // Start from the cached shelf policy so an org's ban applies before the refresh resolves.
    policy: cachedPolicy(runtime, dataDir),
    text: "",
  };
  let disposed = false;

  const policyReady = runtime.configured
    ? buildPromptState(runtime, fetch, dataDir)
        .then((next) => {
          if (!disposed) promptState = next;
        })
        .catch(() => {
          // Fail-soft: keep empty/degraded state without throwing.
        })
    : Promise.resolve();

  const isPrivateModeAllowed = (): boolean => promptState.policy.allowPrivateMode;

  host.inject(["systemPrompt"], (promptCtx) => {
    const systemPrompt = promptCtx.systemPrompt as CordisSystemPromptService | undefined;
    if (!systemPrompt || typeof systemPrompt.section !== "function") return;
    registerPromptSection(systemPrompt, runtime, () => promptState.text);
  });

  host.inject(["commands"], (commandCtx) => {
    const commands = commandCtx.commands as CordisCommandRuntime | undefined;
    if (!commands || typeof commands.register !== "function") return;
    if (runtime.configured)
      registerCommands(commands, privateMode, async () => {
        await policyReady;
        return promptState.policy;
      });
  });

  const capture = createCaptureController(runtime, privateMode, isPrivateModeAllowed);

  host.on("session/event", (session, event) => {
    capture.onSessionEvent(session as CordisSession, event as CordisSessionEvent);
  });

  host.on("session/disposed", (session) => {
    capture.onSessionDisposed(session as CordisSession);
  });

  host.effect(() => () => {
    disposed = true;
    capture.dispose();
  });
}

export default {
  name,
  Config,
  apply,
};
