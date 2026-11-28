// Antigravity `SessionStart` awareness + capture-status banner (pure, testable).
// Emits Antigravity's `injectSteps` protojson payload so the awareness line and
// capture-gate status enter the conversation cleanly.

import fs from "node:fs";
import { cursorsDir } from "./cursor.mjs";

/**
 * Format text as an Antigravity `SessionStart` `injectSteps` JSON payload.
 * Empty/null input resolves to `"{}"` (clean no-op).
 *
 * @param {string|null|undefined} text
 * @returns {string}
 */
export function formatInjectSteps(text) {
  if (typeof text !== "string" || !text.trim()) return "{}";
  return JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: text } }],
  });
}

/**
 * Derive `<origin>/healthz` from `LIBRARIAN_MCP_URL`, or null if unusable.
 *
 * @param {string|undefined} mcpUrl
 * @returns {string|null}
 */
export function deriveHealthzUrl(mcpUrl) {
  if (!mcpUrl || typeof mcpUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return `${parsed.origin}/healthz`;
}

/**
 * Probe `/healthz` for capture status. Never throws; bounded to 2 s timeout.
 *
 * @param {Record<string,string|undefined>} env
 * @param {{fetch?: typeof globalThis.fetch}} [deps]
 * @returns {Promise<{reachable: boolean, captureEnabled?: boolean, intakeEnabled?: boolean,
 *   journalSupported?: boolean}>}
 */
export async function probeStatus(env, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const url = deriveHealthzUrl(env && env.LIBRARIAN_MCP_URL);
  if (!url || typeof doFetch !== "function") return { reachable: false };
  const token = env.LIBRARIAN_AGENT_TOKEN;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const response = await doFetch(url, { headers, redirect: "error", signal: controller.signal });
    if (!response.ok) return { reachable: false };
    const json = await response.json();
    const isObject = Boolean(json && typeof json === "object");
    return {
      reachable: true,
      captureEnabled: isObject && json.capture === "enabled",
      intakeEnabled:
        isObject && Object.prototype.hasOwnProperty.call(json, "intake")
          ? json.intake === "enabled"
          : isObject && json.capture === "enabled",
      journalSupported: isObject && Object.prototype.hasOwnProperty.call(json, "journal"),
    };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check whether this client has ever written a capture cursor under `$PLUGIN_DATA`.
 *
 * @param {string} dataDir
 * @param {{fs?: typeof import("node:fs")}} [deps]
 * @returns {{everShipped: boolean}}
 */
export function probeShipping(dataDir, deps = {}) {
  const fsDep = deps.fs ?? fs;
  try {
    const names = fsDep.readdirSync(cursorsDir(dataDir));
    const real = names.filter((n) => n && !n.startsWith(".") && !n.includes(".tmp-"));
    return { everShipped: real.length > 0 };
  } catch {
    return { everShipped: false };
  }
}

/** Static awareness line — always present when the hook runs. */
export const AWARENESS_LINE =
  "The Librarian is this environment's durable memory: you have `recall` and " +
  "`remember`. Call `recall` before answering when prior context may exist " +
  "(especially after a compaction or reset). Call `remember` only for something " +
  "that will matter later and isn't obvious from the working directory.";

/**
 * True only when `LIBRARIAN_AUTO_SAVE` is `"false"` (case-insensitive).
 *
 * @param {Record<string,string|undefined>} env
 * @returns {boolean}
 */
export function isAutoSaveOff(env) {
  const v = env && env.LIBRARIAN_AUTO_SAVE;
  return typeof v === "string" && v.trim().toLowerCase() === "false";
}

/**
 * Build the deterministic SessionStart banner text.
 *
 * @param {{
 *   status: {reachable: boolean, captureEnabled?: boolean, intakeEnabled?: boolean},
 *   env: Record<string,string|undefined>,
 *   shipping?: {everShipped: boolean},
 * }} input
 * @returns {string}
 */
export function buildBanner({ status, env, shipping }) {
  const lines = [AWARENESS_LINE];
  const e = env || {};
  const s = status || { reachable: false };

  if (isAutoSaveOff(e)) {
    lines.push(
      "⚠ Automatic capture is OFF on this machine: LIBRARIAN_AUTO_SAVE=false. " +
        "Nothing from this session will be saved automatically. To re-enable, " +
        "unset LIBRARIAN_AUTO_SAVE (or set it to anything but `false`) and restart " +
        "Antigravity. You can still `remember` facts explicitly.",
    );
    return lines.join("\n\n");
  }

  if (!s.reachable) {
    return lines.join("\n\n");
  }

  if (s.captureEnabled && s.intakeEnabled === false) {
    lines.push(
      "Automatic capture is on for the journal only: your conversations are kept as a " +
        "dated history, but curator intake is off, so no memories are filed from them. " +
        "`remember` durable facts explicitly so they are not lost.",
    );
  } else if (s.captureEnabled) {
    if (shipping && shipping.everShipped === false) {
      lines.push(
        "⚠ The Librarian server's capture is ON, but this client has not shipped " +
          "any transcript yet (no capture cursors under $PLUGIN_DATA). If capture " +
          "does not begin after a turn or two, verify LIBRARIAN_MCP_URL and " +
          "LIBRARIAN_AGENT_TOKEN are exported in your shell and check capture.log. " +
          "Until confirmed, `remember` durable facts explicitly so they are not lost.",
      );
    } else {
      lines.push(
        "Automatic capture is active: your turns are captured and durable lessons " +
          "filed for you — no need to call `remember` for routine facts.",
      );
    }
  } else {
    lines.push(
      "⚠ Automatic capture is OFF server-side: curator intake and the journal are " +
        "both disabled, so nothing is being captured or extracted. To re-enable, turn " +
        "intake on in the Librarian dashboard (Settings → Curator → Intake). Until " +
        "then, `remember` durable facts explicitly so they are not lost.",
    );
  }

  return lines.join("\n\n");
}
