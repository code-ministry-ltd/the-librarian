import { formatToolBreadcrumb } from "./capture-helpers.mjs";

export function extractProse(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join("\n");
}
const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
const label = (v) => (typeof v === "string" ? v.trim() : "");

function usageOf(message, data, id, ts) {
  const u = message.usage ?? data.usage ?? (message === data ? message : data);
  const cache_read = count(
    u.cacheReadTokens ??
      u.cache_read ??
      u.cache_read_input_tokens ??
      u.cacheReadInputTokens ??
      u.cached_tokens ??
      u.prompt_tokens_details?.cached_tokens ??
      u.prompt_cache_hit_tokens ??
      u.cacheRead,
  );
  const cache_write = count(
    u.cacheWriteTokens ??
      u.cache_write ??
      u.cache_creation_input_tokens ??
      u.cacheCreationInputTokens ??
      u.cacheWrite,
  );
  const input_uncached = count(
    u.input_uncached ??
      u.prompt_cache_miss_tokens ??
      (u.prompt_tokens != null
        ? Math.max(0, count(u.prompt_tokens) - cache_read)
        : (u.input_tokens ?? u.inputTokens ?? u.input)),
  );
  let output = count(u.output ?? u.output_tokens ?? u.outputTokens ?? u.completion_tokens);
  let reasoning = count(
    u.reasoningTokens ??
      u.reasoning ??
      u.reasoning_tokens ??
      u.completion_tokens_details?.reasoning_tokens,
  );
  if (u.outputTokens != null || u.completion_tokens != null) {
    reasoning = Math.min(reasoning, output);
    output -= reasoning;
  }
  if (!input_uncached && !cache_read && !cache_write && !output && !reasoning) return null;
  const model = label(message.model) || label(data.model) || label(u.model) || "unknown";
  const provider = label(message.provider) || label(data.provider) || label(u.provider);
  const cost = message.cost_usd ?? data.cost_usd ?? u.cost_usd ?? u.cost;
  return {
    id,
    ts,
    model,
    input_uncached,
    cache_read,
    cache_write,
    output,
    reasoning,
    ...(provider ? { provider } : {}),
    ...(Number.isFinite(cost) && cost >= 0 ? { cost_usd: cost } : {}),
  };
}

function toolId(b) {
  return label(b.toolCallId ?? b.callId ?? b.tool_use_id ?? b.tool_call_id ?? b.call_id ?? b.id);
}
const toolName = (b) => label(b.toolName) || label(b.name) || "tool";

// Hold only safe event fields. Flush an unpaired call with an unknown outcome.
export function createCordisDecoder(sessionId) {
  let items = [];
  let sequence = 0;
  // A rewind can cross turn boundaries in an archive. Resolve pairings and
  // fallback usage only after rewinds have removed the discarded events.
  function finish() {
    const calls = new Map();
    const completed = new Set();
    let hasUsage = false;
    const output = [];
    function endTurn() {
      for (const { name, eventSeq, ts } of calls.values())
        output.push(unknownTool(name, eventSeq, ts));
      calls.clear();
      completed.clear();
      hasUsage = false;
    }
    for (const item of items) {
      const { kind, eventSeq, id, ts, name } = item;
      if (kind === "call") {
        if (!id) output.push(unknownTool(name, eventSeq, ts));
        else if (!completed.has(id) && (!calls.has(id) || name !== "tool")) calls.set(id, item);
      } else if (kind === "result") {
        if (id && completed.has(id)) continue;
        const pending = calls.get(id);
        if (id) {
          calls.delete(id);
          completed.add(id);
        }
        const toolName = pending?.name ?? name;
        output.push({
          kind: "turn",
          eventSeq,
          turn: {
            role: "tool",
            tool_name: toolName,
            tool_ok: item.ok,
            text: toolName + item.suffix,
            ts,
          },
        });
      } else if (kind === "end") {
        if (!hasUsage && item.usage) output.push({ kind: "usage", eventSeq, usage: item.usage });
        endTurn();
      } else {
        if (kind === "usage") hasUsage = true;
        output.push(item);
      }
    }
    endTurn();
    items = [];
    return output.sort((a, b) => a.eventSeq - b.eventSeq);
  }
  function unknownTool(name, eventSeq, ts) {
    const { toolName } = formatToolBreadcrumb({ toolName: name, ok: true });
    return {
      kind: "turn",
      eventSeq,
      turn: { role: "tool", tool_name: toolName, text: toolName + "() -> unknown", ts },
    };
  }
  function push(event, ts) {
    const data = event.data ?? {};
    const seq = Number.isSafeInteger(event.seq) ? event.seq : sequence + 1;
    sequence = seq;
    const turn = (role, text, extra = {}) => {
      if (text) items.push({ kind: "turn", eventSeq: seq, turn: { role, text, ts, ...extra } });
    };
    function call(b) {
      const { toolName: name } = formatToolBreadcrumb({ toolName: toolName(b), ok: true });
      items.push({ kind: "call", eventSeq: seq, ts, id: toolId(b), name });
    }
    function result(b) {
      const exitCode = b.exit_code ?? b.exitCode;
      const ok = !(
        b.is_error ||
        b.isError ||
        b.error ||
        b.output?.type === "error-text" ||
        b.output?.type === "error-json" ||
        (Number.isInteger(exitCode) && exitCode !== 0)
      );
      const crumb = formatToolBreadcrumb({
        toolName: toolName(b),
        ok,
        exitCode,
        error: b.error,
        stderr: b.stderr,
        output: typeof b.output === "string" ? b.output : extractProse(b.content),
      });
      items.push({
        kind: "result",
        eventSeq: seq,
        ts,
        id: toolId(b),
        name: crumb.toolName,
        ok: crumb.toolOk,
        suffix: crumb.text.slice(crumb.toolName.length),
      });
    }
    const message = data.message ?? data;
    const blocks = Array.isArray(message.content) ? message.content : [];
    switch (event.type) {
      case "session/rewind":
        if (Number.isInteger(data.seq) && data.seq >= 0) {
          items = items.filter((item) => item.eventSeq < data.seq);
        }
        break;
      case "session/compact":
      case "compaction":
        turn("compaction", "Context compacted.");
        break;
      case "user/message": {
        const source = message.source ?? data.source;
        const text = extractProse(message.content);
        if (!source || source.kind === "user" || source === "user") turn("user", text);
        else if (
          source.kind === "plugin" &&
          source.plugin === "the-librarian" &&
          source.form === "notice" &&
          text.startsWith("Private mode is ")
        )
          turn("user", text);
        if (source && source.kind !== "user" && source !== "user") return;
        break;
      }
      case "assistant/message":
        turn("assistant", extractProse(message.content));
        break;
      case "tool/call":
        call(data);
        return;
      case "tool/result":
        if (!blocks.some((b) => ["tool-result", "tool_result", "toolResult"].includes(b?.type)))
          result(data);
        break;
      case "turn/end":
        break;
      default:
        return;
    }
    if (["assistant/message", "user/message", "tool/result"].includes(event.type))
      for (const b of blocks) {
        if (["tool_use", "tool_call", "tool-call", "toolCall"].includes(b?.type)) call(b);
        else if (["tool-result", "tool_result", "toolResult"].includes(b?.type)) result(b);
      }
    if (event.type === "assistant/message" || event.type === "turn/end") {
      const usage = usageOf(message, data, sessionId + ":" + seq, ts);
      if (event.type === "turn/end") items.push({ kind: "end", eventSeq: seq, usage });
      else if (usage) items.push({ kind: "usage", eventSeq: seq, usage });
    }
  }
  return { push, finish };
}
