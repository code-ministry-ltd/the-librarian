// Codex v2 transcript parser (pure, testable, Node stdlib only).
//
// Extracts chronologically ordered turns + token-usage events from Codex rollout JSONL:
//   - Canonical user prose (`event_msg/user_message`) + assistant prose (`response_item/message` output_text)
//   - Compaction markers (`event_msg/context_compacted` or top-level `compacted`) -> `role: "compaction"`
//   - Failure-aware tool breadcrumbs (`function_call` / `custom_tool_call` + `*_output`,
//     plus `mcp_tool_call_end` and `patch_apply_end`)
//   - Token usage from `event_msg/token_count` (`last_token_usage` or delta of `total_token_usage`,
//     OpenAI cache-miss math: `input_uncached = max(0, input_tokens - cached_input_tokens)`)
//     with `model` tracked from `turn_context` / `session_meta`.

import { createHash } from "node:crypto";
import { formatToolBreadcrumb, sanitizeArgs } from "./capture-helpers.mjs";

const LF = 0x0a;

export function deriveConvId(hook) {
  const sid = hook && typeof hook.session_id === "string" ? hook.session_id.trim() : "";
  if (sid) return sid;
  const tp = hook && typeof hook.transcript_path === "string" ? hook.transcript_path.trim() : "";
  if (tp) {
    const base = tp.split(/[\\/]/).pop() || "";
    const stem = base.replace(/\.[^.]+$/, "");
    if (stem) {
      const hash8 = createHash("sha256").update(tp).digest("hex").slice(0, 8);
      return `${stem}-${hash8}`;
    }
  }
  return null;
}

export function completeLineBytes(buf) {
  if (!buf || buf.length === 0) return 0;
  const lastLf = buf.lastIndexOf(LF);
  return lastLf === -1 ? 0 : lastLf + 1;
}

export function parseCompleteEntries(chunk) {
  const entries = [];
  let invalidLines = 0;
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      invalidLines += 1;
    }
  }
  return { entries, invalidLines };
}

function assistantText(content) {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b) => b && typeof b === "object" && b.type === "output_text" && typeof b.text === "string",
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function parseMaybeJson(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function detectExitCode(outputText) {
  if (typeof outputText !== "string") return null;
  const m = /(?:^|\n)Process exited with code (\d+)|(?:^|\n)Exit code:\s*(\d+)/i.exec(outputText);
  if (!m) return null;
  const num = Number(m[1] ?? m[2]);
  return Number.isInteger(num) ? num : null;
}

function extractOutputText(rawOutput) {
  if (typeof rawOutput === "string") return rawOutput;
  if (Array.isArray(rawOutput)) {
    return rawOutput
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof item.text === "string") return item.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (rawOutput && typeof rawOutput === "object") {
    if (typeof rawOutput.output === "string") return rawOutput.output;
    try {
      return JSON.stringify(rawOutput);
    } catch {
      return String(rawOutput);
    }
  }
  return "";
}

function sameTotals(a, b) {
  if (!a || !b) return false;
  return (
    a.input_tokens === b.input_tokens &&
    a.cached_input_tokens === b.cached_input_tokens &&
    a.output_tokens === b.output_tokens &&
    a.reasoning_output_tokens === b.reasoning_output_tokens
  );
}

function normalizeUsageBlock(u) {
  if (!u || typeof u !== "object") return null;
  const input = Math.max(0, Math.trunc(Number(u.input_tokens ?? 0) || 0));
  const cached = Math.max(0, Math.trunc(Number(u.cached_input_tokens ?? 0) || 0));
  const output = Math.max(0, Math.trunc(Number(u.output_tokens ?? 0) || 0));
  const reasoning = Math.max(0, Math.trunc(Number(u.reasoning_output_tokens ?? 0) || 0));
  if (input + cached + output + reasoning === 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
  };
}

/**
 * Extract chronological turns + OpenAI token usage events from Codex rollout JSONL.
 */
export function extractCodexEvents(
  entries,
  { convId, lastModel = null, lastTotalUsage = null, pendingCalls = {} },
) {
  let currentModel = lastModel;
  let prevTotals = lastTotalUsage;
  const pending = { ...pendingCalls };
  const events = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    const ts = typeof e.timestamp === "string" ? e.timestamp : undefined;
    const payload = e.payload && typeof e.payload === "object" ? e.payload : {};

    // Track model from `session_meta` / `turn_context`.
    if (e.type === "session_meta" || e.type === "turn_context") {
      const m =
        (typeof payload.model === "string" && payload.model.trim()) ||
        (typeof e.model === "string" && e.model.trim());
      if (m) currentModel = m;
      continue;
    }

    // Compaction boundaries -> `role: "compaction"`.
    if (
      e.type === "compacted" ||
      (e.type === "event_msg" && payload.type === "context_compacted")
    ) {
      const text =
        (typeof payload.summary === "string" && payload.summary.trim()) ||
        (typeof payload.message === "string" && payload.message.trim()) ||
        "Context compacted";
      events.push({
        kind: "turn",
        turn: ts ? { role: "compaction", text, ts } : { role: "compaction", text },
      });
      continue;
    }

    if (e.type === "event_msg") {
      if (payload.type === "user_message" && typeof payload.message === "string") {
        const text = payload.message.trim();
        if (text) {
          events.push({
            kind: "turn",
            turn: ts ? { role: "user", text, ts } : { role: "user", text },
          });
        }
        continue;
      }

      if (payload.type === "token_count" && payload.info && typeof payload.info === "object") {
        const totals = normalizeUsageBlock(payload.info.total_token_usage);
        const lastStep = normalizeUsageBlock(payload.info.last_token_usage);
        // Codex occasionally re-emits the identical total_token_usage snapshot twice.
        if (totals && sameTotals(totals, prevTotals)) {
          continue;
        }

        let step = lastStep;
        if (!step && totals) {
          step = {
            input_tokens: Math.max(0, totals.input_tokens - (prevTotals?.input_tokens ?? 0)),
            cached_input_tokens: Math.max(
              0,
              totals.cached_input_tokens - (prevTotals?.cached_input_tokens ?? 0),
            ),
            output_tokens: Math.max(0, totals.output_tokens - (prevTotals?.output_tokens ?? 0)),
            reasoning_output_tokens: Math.max(
              0,
              totals.reasoning_output_tokens - (prevTotals?.reasoning_output_tokens ?? 0),
            ),
          };
        }

        if (totals) prevTotals = totals;
        if (step && step.input_tokens + step.output_tokens + step.reasoning_output_tokens > 0) {
          // OpenAI cache-miss math: `input_tokens` INCLUDES `cached_input_tokens`.
          const cacheRead = Math.min(step.input_tokens, step.cached_input_tokens);
          const inputUncached = Math.max(0, step.input_tokens - cacheRead);
          const dedupeKey = totals
            ? `${totals.input_tokens}:${totals.cached_input_tokens}:${totals.output_tokens}:${totals.reasoning_output_tokens}`
            : `${ts ?? "t"}:${i}`;
          const model =
            (typeof payload.info.model === "string" && payload.info.model.trim()) ||
            currentModel ||
            "codex";
          const usage = {
            id: `${convId}:tok:${dedupeKey}`,
            model,
            provider: "openai",
            input_uncached: inputUncached,
            cache_read: cacheRead,
            cache_write: 0,
            output: step.output_tokens,
            reasoning: step.reasoning_output_tokens,
          };
          if (ts) usage.ts = ts;
          events.push({ kind: "usage", usage });
        }
        continue;
      }

      if (payload.type === "mcp_tool_call_end" || payload.type === "patch_apply_end") {
        const toolName =
          (typeof payload.tool === "string" && payload.tool) ||
          (typeof payload.name === "string" && payload.name) ||
          (payload.type === "patch_apply_end" ? "apply_patch" : "mcp_tool");
        const ok = payload.success !== false && !payload.error;
        const crumb = formatToolBreadcrumb({
          toolName,
          args: payload.arguments ?? payload.changes,
          ok,
          stdout: typeof payload.stdout === "string" ? payload.stdout : undefined,
          stderr: typeof payload.stderr === "string" ? payload.stderr : undefined,
          error: typeof payload.error === "string" ? payload.error : undefined,
          output: typeof payload.result === "string" ? payload.result : undefined,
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
      continue;
    }

    if (e.type === "response_item") {
      if (payload.type === "message" && payload.role === "assistant") {
        const text = assistantText(payload.content);
        if (text) {
          events.push({
            kind: "turn",
            turn: ts ? { role: "assistant", text, ts } : { role: "assistant", text },
          });
        }
        continue;
      }

      if (
        (payload.type === "function_call" || payload.type === "custom_tool_call") &&
        typeof payload.call_id === "string" &&
        typeof payload.name === "string"
      ) {
        const rawArgs = payload.arguments ?? payload.input;
        const parsedArgs = parseMaybeJson(rawArgs);
        pending[payload.call_id] = {
          name: payload.name,
          args: sanitizeArgs(parsedArgs),
        };
        continue;
      }

      if (
        (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") &&
        typeof payload.call_id === "string"
      ) {
        const matched = pending[payload.call_id];
        delete pending[payload.call_id];
        const outputText = extractOutputText(payload.output);
        const exitCode = detectExitCode(outputText);
        let parsedOut = null;
        if (outputText.trim().startsWith("{")) {
          try {
            parsedOut = JSON.parse(outputText);
          } catch {
            // plain text output
          }
        }
        const metaExit =
          parsedOut && typeof parsedOut?.metadata?.exit_code === "number"
            ? parsedOut.metadata.exit_code
            : exitCode;
        const ok =
          payload.is_error !== true &&
          (metaExit === null || metaExit === 0) &&
          !(parsedOut && typeof parsedOut.error === "string" && parsedOut.error.length > 0);
        const crumb = formatToolBreadcrumb({
          toolName: matched?.name || "tool",
          args: matched?.args,
          ok,
          exitCode: metaExit,
          output: parsedOut && typeof parsedOut.output === "string" ? parsedOut.output : outputText,
          error:
            parsedOut && typeof parsedOut.error === "string"
              ? parsedOut.error
              : !ok && metaExit !== null
                ? `exited with code ${metaExit}`
                : undefined,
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
  }

  return {
    events,
    lastModel: currentModel,
    lastTotalUsage: prevTotals,
    pendingCalls: pending,
  };
}
