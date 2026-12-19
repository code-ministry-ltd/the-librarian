// OpenCode v2 transcript parser (pure, testable, Node stdlib only).

import { formatToolBreadcrumb } from "./capture-helpers.mjs";

export function deriveConvId(input) {
  const sid = input && typeof input.sessionID === "string" ? input.sessionID.trim() : "";
  return sid || null;
}

function messageText(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (p) =>
        p &&
        typeof p === "object" &&
        p.type === "text" &&
        p.synthetic !== true &&
        p.ignored !== true &&
        typeof p.text === "string",
    )
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function toIso(epochMs) {
  return typeof epochMs === "number" && Number.isFinite(epochMs)
    ? new Date(epochMs).toISOString()
    : undefined;
}

function hasInFlightTool(parts) {
  if (!Array.isArray(parts)) return false;
  return parts.some(
    (p) =>
      p &&
      typeof p === "object" &&
      p.type === "tool" &&
      p.state &&
      typeof p.state === "object" &&
      (p.state.status === "pending" || p.state.status === "running"),
  );
}

/**
 * Determine whether a message is still in flight so the cursor stops BEFORE it
 * rather than permanently skipping pending tool outputs or unpopulated token counts.
 */
function isMessageInFlight(message, isLastMessage, ended) {
  if (!message || typeof message !== "object") return false;
  const info = message.info;
  if (!info || typeof info !== "object" || info.role !== "assistant") return false;
  if (hasInFlightTool(message.parts)) return true;
  if (!ended && isLastMessage && info.summary !== true) {
    const hasCompleted = typeof info.time?.completed === "number";
    const hasTokens = Boolean(info.tokens && typeof info.tokens === "object");
    if (!hasCompleted && !hasTokens) return true;
  }
  return false;
}

/**
 * Convert finalized OpenCode session messages into chronological capture events.
 * Stops advancing `nextMessageIndex` at the first in-flight assistant message so
 * pending tool breadcrumbs and streaming token usage are captured once finalized.
 */
export function extractOpenCodeEvents(messages, { convId, fromMessageIndex = 0, ended = false }) {
  if (!Array.isArray(messages)) return { events: [], nextMessageIndex: fromMessageIndex };
  const start = Math.max(0, Math.min(fromMessageIndex, messages.length));
  const events = [];
  let nextMessageIndex = start;

  for (let i = start; i < messages.length; i++) {
    const m = messages[i];
    if (isMessageInFlight(m, i === messages.length - 1, ended)) {
      break;
    }
    nextMessageIndex = i + 1;

    if (!m || typeof m !== "object") continue;
    const info = m.info;
    if (!info || typeof info !== "object") continue;
    const role = info.role;
    if (role !== "user" && role !== "assistant") continue;

    events.push(...decodeOpenCodeMessage(info, m.parts, convId, `m${i}`));
  }

  return { events, nextMessageIndex };
}

// The legacy SQLite rows and SDK share message fields. Newer SQLite rows
// keep the role and part types in columns and user prose on the message.
export function decodeOpenCodeMessage(info, parts, convId, fallbackId) {
  const role = info.role;
  const events = [];
  const ts = toIso(info.time?.created);

  if (info.summary === true) {
    const compactText = "Session compacted";
    events.push({
      kind: "turn",
      turn: ts
        ? { role: "compaction", text: compactText, ts }
        : { role: "compaction", text: compactText },
    });
  } else {
    const prose = messageText(parts);
    if (prose) {
      events.push({
        kind: "turn",
        turn: ts ? { role, text: prose, ts } : { role, text: prose },
      });
    }

    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (!p || typeof p !== "object" || p.type !== "tool") continue;
        const state = p.state && typeof p.state === "object" ? p.state : null;
        if (!state) continue;
        if (state.status !== "completed" && state.status !== "error") continue;
        const ok = state.status === "completed";
        const toolName =
          typeof p.tool === "string" && p.tool.trim()
            ? p.tool.trim()
            : typeof p.name === "string"
              ? p.name
              : "tool";
        const crumb = formatToolBreadcrumb({
          toolName,

          ok,
          exitCode: typeof state.exitCode === "number" ? state.exitCode : undefined,
          output: typeof state.output === "string" ? state.output : undefined,
          error: typeof state.error === "string" ? state.error : undefined,
        });
        events.push({
          kind: "turn",
          turn: {
            role: "tool",
            text: crumb.text,
            tool_name: crumb.toolName,
            tool_ok: crumb.toolOk,
            callTs: toIso(state.time?.start) ?? ts ?? "",
            ts: toIso(state.time?.end) ?? ts,
          },
        });
      }
    }
  }
  if (role === "assistant" && info.tokens && typeof info.tokens === "object") {
    const t = info.tokens;
    const modelId = typeof info.modelID === "string" ? info.modelID.trim() : "";
    const providerId = typeof info.providerID === "string" ? info.providerID.trim() : "";
    const model = providerId && modelId ? `${providerId}/${modelId}` : modelId;
    const inputUncached = Math.max(0, Math.trunc(Number(t.input ?? 0) || 0));
    const cacheRead = Math.max(0, Math.trunc(Number(t.cache?.read ?? 0) || 0));
    const cacheWrite = Math.max(0, Math.trunc(Number(t.cache?.write ?? 0) || 0));
    const output = Math.max(0, Math.trunc(Number(t.output ?? 0) || 0));
    const reasoning = Math.max(0, Math.trunc(Number(t.reasoning ?? 0) || 0));
    if (model && inputUncached + cacheRead + cacheWrite + output + reasoning > 0) {
      const msgId = (typeof info.id === "string" && info.id.trim()) || fallbackId;
      const usage = {
        id: `${convId}:${msgId}`,
        model,
        ...(providerId ? { provider: providerId } : {}),
        input_uncached: inputUncached,
        cache_read: cacheRead,
        cache_write: cacheWrite,
        output,
        reasoning,
        ...(typeof info.cost === "number" && Number.isFinite(info.cost)
          ? { cost_usd: info.cost }
          : {}),
        ...(ts ? { ts } : {}),
      };
      events.push({ kind: "usage", usage });
    }
  }

  return events;
}
