// Pi v2 transcript extraction (pure, testable, zero external runtime deps).
//
// Extracts chronologically ordered turns + token usage from Pi's `AgentMessage[]`:
//   - User & assistant prose turns
//   - Compaction summaries (`role: "compaction"` / `"compactionSummary"`) -> `role: "compaction"`
//   - Failure-aware `toolCall` + `toolResult` breadcrumbs (`role: "tool"`)
//   - Assistant `usage` (`input`, `cacheRead`, `cacheWrite`, `output`, `cost.total`) +
//     `model` + `provider` (captured even on tool-only assistant steps!)

import {
  formatToolBreadcrumb,
  sanitizeArgs,
  type CapturedTurnInput,
  type CapturedUsageInput,
} from "./capture-helpers.mjs";

export const HARNESS = "pi" as const;

type PiCaptureEvent =
  { kind: "turn"; turn: CapturedTurnInput } | { kind: "usage"; usage: CapturedUsageInput };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { type: "text"; text: string } =>
        isRecord(b) && b.type === "text" && typeof b.text === "string",
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function toIsoTs(timestamp: unknown): string | undefined {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return undefined;
  try {
    return new Date(timestamp).toISOString();
  } catch {
    return undefined;
  }
}

function nonNegInt(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Convert Pi's `AgentMessage[]` into chronological turn and token-usage events.
 */
export function extractPiEvents(
  messages: unknown[],
  opts: { convId: string; deltaSeq: number },
): PiCaptureEvent[] {
  if (!Array.isArray(messages)) return [];
  const pendingCalls = new Map<string, { name: string; args: unknown }>();
  const events: PiCaptureEvent[] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    const role = m.role;
    const ts = toIsoTs(m.timestamp);

    if (role === "compaction" || role === "compactionSummary") {
      const text =
        (typeof m.summary === "string" && m.summary.trim()) ||
        extractText(m.content) ||
        "Session compacted";
      events.push({
        kind: "turn",
        turn: ts ? { role: "compaction", text, ts } : { role: "compaction", text },
      });
      continue;
    }

    if (role === "user") {
      const text = extractText(m.content);
      if (text) {
        events.push({
          kind: "turn",
          turn: ts ? { role: "user", text, ts } : { role: "user", text },
        });
      }
      continue;
    }

    if (role === "assistant") {
      // Remember toolCall blocks to pair with upcoming toolResult messages.
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (
            isRecord(block) &&
            block.type === "toolCall" &&
            typeof block.id === "string" &&
            typeof block.name === "string"
          ) {
            pendingCalls.set(block.id, {
              name: block.name,
              args: sanitizeArgs(block.arguments),
            });
          }
        }
      }

      const text = extractText(m.content);
      if (text) {
        events.push({
          kind: "turn",
          turn: ts ? { role: "assistant", text, ts } : { role: "assistant", text },
        });
      }

      // Extract assistant token usage (`input`, `cacheRead`, `cacheWrite`, `output`, `cost.total`).
      if (isRecord(m.usage)) {
        const u = m.usage;
        const rawModel = typeof m.model === "string" ? m.model.trim() : "";
        const provider = typeof m.provider === "string" ? m.provider.trim() : "";
        const model =
          provider && rawModel && !rawModel.includes("/") ? `${provider}/${rawModel}` : rawModel;

        const inputUncached = nonNegInt(u.input);
        const cacheRead = nonNegInt(u.cacheRead);
        const cacheWrite = nonNegInt(u.cacheWrite);
        const output = nonNegInt(u.output);
        const reasoning = nonNegInt(u.reasoning ?? u.thinking);
        const costObj = isRecord(u.cost) ? u.cost : null;
        const costUsd =
          costObj && typeof costObj.total === "number" && Number.isFinite(costObj.total)
            ? costObj.total
            : undefined;

        if (model && inputUncached + cacheRead + cacheWrite + output + reasoning > 0) {
          const msgKey =
            (typeof m.id === "string" && m.id.trim()) ||
            (typeof m.timestamp === "number" ? String(m.timestamp) : `d${opts.deltaSeq}:i${i}`);
          events.push({
            kind: "usage",
            usage: {
              id: `${opts.convId}:${msgKey}`,
              model,
              ...(provider ? { provider } : {}),
              input_uncached: inputUncached,
              cache_read: cacheRead,
              cache_write: cacheWrite,
              output,
              reasoning,
              ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
              ...(ts ? { ts } : {}),
            },
          });
        }
      }
      continue;
    }

    if (role === "toolResult") {
      const callId = typeof m.toolCallId === "string" ? m.toolCallId : "";
      const matched = callId ? pendingCalls.get(callId) : undefined;
      if (callId) pendingCalls.delete(callId);
      const toolName =
        matched?.name || (typeof m.toolName === "string" && m.toolName.trim()) || "tool";
      const isError = m.isError === true;
      const rawOutput = extractText(m.content);
      const crumb = formatToolBreadcrumb({
        toolName,
        args: matched?.args,
        ok: !isError,
        output: rawOutput,
        error: isError ? rawOutput.split("\n")[0]?.slice(0, 240) : undefined,
      });
      events.push({
        kind: "turn",
        turn: {
          role: "tool",
          text: crumb.text,
          tool_name: crumb.toolName,
          tool_ok: crumb.toolOk,
          ...(ts ? { ts } : {}),
        },
      });
    }
  }

  return events;
}
