// Antigravity v2 transcript parser (pure, testable, Node stdlib only).

import { formatToolBreadcrumb } from "./capture-helpers.mjs";

const LF = 0x0a;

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
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      } else {
        invalidLines += 1;
      }
    } catch {
      invalidLines += 1;
    }
  }
  return { entries, invalidLines };
}

export function extractUserText(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<USER_REQUEST>")) {
    const endIdx = trimmed.lastIndexOf("</USER_REQUEST>");
    if (endIdx !== -1) {
      return trimmed.slice("<USER_REQUEST>".length, endIdx).trim();
    }
  }
  return trimmed
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function hasTruncatedContent(entry) {
  return Array.isArray(entry.truncated_fields) && entry.truncated_fields.includes("content");
}

function nonNegInt(v) {
  return Math.max(0, Math.trunc(Number(v ?? 0) || 0));
}

function extractOptionalUsage(e, conversationId, idx, ts) {
  const u = e.usage || e.token_usage || e.tokenUsage || e;
  if (!u || typeof u !== "object") return null;
  const model =
    (typeof e.model === "string" && e.model.trim()) ||
    (typeof u.model === "string" && u.model.trim()) ||
    "";
  if (!model) return null;

  const cacheRead = nonNegInt(
    u.cache_read ??
      u.cache_read_tokens ??
      u.cached_content_token_count ??
      u.cached_tokens ??
      u.cache_read_input_tokens ??
      0,
  );
  const cacheWrite = nonNegInt(u.cache_write ?? u.cache_creation_input_tokens ?? 0);

  // Cache-miss math:
  //   - Explicit `input_uncached` or Anthropic `input_tokens` (when paired with
  //     `cache_read_input_tokens`) is already uncached.
  //   - Gemini (`prompt_token_count` / `cached_content_token_count`) and OpenAI
  //     (`prompt_tokens` / `cached_tokens`) include cached tokens inside the total
  //     prompt count, so subtract `cacheRead` to avoid double-counting.
  let inputUncached;
  if (u.input_uncached !== undefined) {
    inputUncached = nonNegInt(u.input_uncached);
  } else if (u.prompt_token_count !== undefined || u.prompt_tokens !== undefined) {
    const totalPrompt = nonNegInt(u.prompt_token_count ?? u.prompt_tokens);
    inputUncached = Math.max(0, totalPrompt - cacheRead);
  } else if (u.input_tokens !== undefined) {
    const rawInput = nonNegInt(u.input_tokens);
    inputUncached =
      u.cached_tokens !== undefined || u.cached_content_token_count !== undefined
        ? Math.max(0, rawInput - cacheRead)
        : rawInput;
  } else {
    inputUncached = 0;
  }

  const output = nonNegInt(
    u.output ?? u.output_tokens ?? u.candidates_token_count ?? u.completion_tokens ?? 0,
  );
  const reasoning = nonNegInt(
    u.reasoning ??
      u.reasoning_tokens ??
      u.thoughts_token_count ??
      u.thinking_tokens ??
      u.reasoning_output_tokens ??
      0,
  );

  if (inputUncached + cacheRead + cacheWrite + output + reasoning === 0) return null;
  const stepId = e.step_id || e.id || `${ts ?? "t"}:${idx}`;
  return {
    id: `${conversationId}:${stepId}`,
    model,
    provider: typeof e.provider === "string" && e.provider ? e.provider : undefined,
    input_uncached: inputUncached,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    reasoning,
    ...(ts ? { ts } : {}),
  };
}

export function extractAntigravityEvents(entries, { conversationId, pendingCalls = {} }) {
  const pending = { ...pendingCalls };
  const events = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    if (hasTruncatedContent(e)) {
      events.push({
        kind: "turn",
        turn: { role: "user", text: "", truncated: true, ts: e.created_at },
      });
      if (e.type === "PLANNER_RESPONSE") {
        const usage = extractOptionalUsage(e, conversationId, i, e.created_at);
        if (usage) events.push({ kind: "usage", usage });
      }
      continue;
    }
    if (typeof e.status === "string" && e.status !== "DONE" && e.status !== "ERROR") continue;

    const ts = typeof e.created_at === "string" ? e.created_at : undefined;

    if (e.type === "CONTEXT_SUMMARY" || e.type === "COMPACTION") {
      // A generated summary can quote private material from before an upgrade.
      const text = "Context compacted";
      events.push({
        kind: "turn",
        turn: ts ? { role: "compaction", text, ts } : { role: "compaction", text },
      });
      continue;
    }

    const isUser = e.source === "USER_EXPLICIT" && e.type === "USER_INPUT";
    const isAssistant = (e.source === "MODEL" || e.source == null) && e.type === "PLANNER_RESPONSE";

    if (isUser || isAssistant) {
      if (typeof e.content === "string") {
        const text = isUser ? extractUserText(e.content) : e.content.trim();
        if (text) {
          events.push({
            kind: "turn",
            turn: ts
              ? { role: isUser ? "user" : "assistant", text, ts }
              : { role: isUser ? "user" : "assistant", text },
          });
        }
      }

      if (isAssistant && Array.isArray(e.tool_calls)) {
        for (const tc of e.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const id = tc.id || tc.call_id;
          const name = tc.name || tc.tool_name;
          if (typeof id === "string" && typeof name === "string") {
            pending[id] = { name, ts };
          } else if (typeof name === "string") {
            const safe = formatToolBreadcrumb({ toolName: name, ok: true }).toolName;
            events.push({
              kind: "turn",
              turn: { role: "tool", tool_name: safe, text: safe + "() -> unknown", ts },
            });
          }
        }
      }

      if (isAssistant) {
        const usage = extractOptionalUsage(e, conversationId, i, ts);
        if (usage) events.push({ kind: "usage", usage });
      }
      continue;
    }

    const toolCallId =
      (typeof e.tool_call_id === "string" && e.tool_call_id) ||
      (typeof e.call_id === "string" && e.call_id) ||
      "";
    const matched = toolCallId ? pending[toolCallId] : undefined;
    if (toolCallId) delete pending[toolCallId];

    if (matched || e.type === "TOOL_RESULT" || e.type === "GENERIC") {
      const toolName =
        matched?.name ||
        (typeof e.tool_name === "string" && e.tool_name) ||
        (typeof e.name === "string" && e.name) ||
        "tool";
      const ok =
        (!Number.isInteger(e.exit_code) || e.exit_code === 0) &&
        e.status !== "ERROR" &&
        e.is_error !== true &&
        !e.error;
      const output =
        typeof e.output === "string"
          ? e.output
          : typeof e.content === "string"
            ? e.content
            : undefined;
      const crumb = formatToolBreadcrumb({
        toolName,
        ok,
        exitCode: typeof e.exit_code === "number" ? e.exit_code : undefined,
        stderr: typeof e.stderr === "string" ? e.stderr : undefined,
        error: typeof e.error === "string" ? e.error : undefined,
        output,
      });
      events.push({
        kind: "turn",
        turn: {
          role: "tool",
          text: crumb.text,
          callTs: matched?.ts ?? "",
          tool_name: crumb.toolName,
          tool_ok: crumb.toolOk,
          ...(ts ? { ts } : {}),
        },
      });
    }
  }

  return { events, pendingCalls: pending };
}
