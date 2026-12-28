// Claude Code v2 transcript parser (pure, testable, Node stdlib only).

import { formatToolBreadcrumb, redactSecrets } from "./capture-helpers.mjs";

const LF = 0x0a;

export function completeLineBytes(buf) {
  if (!buf || buf.length === 0) return 0;
  const lastLf = buf.lastIndexOf(LF);
  return lastLf === -1 ? 0 : lastLf + 1;
}

/**
 * Parse a complete-line JSONL chunk, counting invalid lines so capture can fail
 * closed (hold cursor) rather than skipping a corrupted transcript line.
 */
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

function extractTextBlocks(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function extractToolResultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && typeof block.text === "string") return block.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * The session's title so far: the user's own name for it if there is one, else the latest one
 * Claude Code wrote. Pass the previous result to carry on from an earlier capture window.
 */
export function extractClaudeTitle(entries, previous = { text: null, custom: false }) {
  let title = previous;
  for (const e of entries) {
    const custom = e?.type === "custom-title";
    const raw = custom ? e.customTitle : e?.type === "ai-title" && !title.custom ? e.aiTitle : null;
    const text = typeof raw === "string" ? redactSecrets(raw).redacted.trim() : "";
    if (text) title = { text, custom };
  }
  return title;
}

/**
 * Extract chronologically ordered capture items (`{ kind: "turn", turn }` or
 * `{ kind: "usage", usage }`) from parsed Claude Code JSONL entries.
 */
export function extractClaudeEvents(entries, { sessionId, pendingTools = {}, seenUsageIds = [] }) {
  const pending = { ...pendingTools };
  const seenSet = new Set(seenUsageIds);
  const nextSeenIds = [...seenUsageIds];

  /** @type {Map<string, { index: number, usage: Record<string, unknown> }>} */
  const latestUsageByMsgId = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== "object" || e.isSidechain === true || e.isMeta === true) continue;
    if (e.type !== "assistant") continue;
    const message = e.message;
    if (!message || typeof message !== "object") continue;
    const u = message.usage;
    const model = typeof message.model === "string" ? message.model.trim() : "";
    if (!u || typeof u !== "object" || !model) continue;

    const rawId =
      (typeof message.id === "string" && message.id.trim()) ||
      (typeof e.uuid === "string" && e.uuid.trim()) ||
      `${typeof e.timestamp === "string" ? e.timestamp : "t"}:${i}`;
    const eventId = `${sessionId}:${rawId}`;
    if (seenSet.has(eventId)) continue;

    const inputUncached = Math.max(0, Math.trunc(Number(u.input_tokens ?? 0) || 0));
    const cacheRead = Math.max(0, Math.trunc(Number(u.cache_read_input_tokens ?? 0) || 0));
    const cacheWrite = Math.max(0, Math.trunc(Number(u.cache_creation_input_tokens ?? 0) || 0));
    const output = Math.max(0, Math.trunc(Number(u.output_tokens ?? 0) || 0));
    const reasoning = Math.max(
      0,
      Math.trunc(
        Number(
          u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens ?? u.reasoning_tokens ?? 0,
        ) || 0,
      ),
    );
    if (inputUncached + cacheRead + cacheWrite + output + reasoning === 0) continue;

    const usageObj = {
      id: eventId,
      model,
      provider: "anthropic",
      input_uncached: inputUncached,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      output:
        u.output_tokens_details?.thinking_tokens != null ? Math.max(0, output - reasoning) : output,
      reasoning,
    };
    if (typeof e.timestamp === "string") usageObj.ts = e.timestamp;
    latestUsageByMsgId.set(eventId, { index: i, usage: usageObj });
  }

  /** @type {Map<number, Record<string, unknown>>} */
  const usageAtIndex = new Map();
  for (const [eventId, rec] of latestUsageByMsgId.entries()) {
    usageAtIndex.set(rec.index, rec.usage);
    seenSet.add(eventId);
    nextSeenIds.push(eventId);
  }

  const events = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    if (e.isSidechain === true || e.isMeta === true) continue;

    const ts = typeof e.timestamp === "string" ? e.timestamp : undefined;

    if (Array.isArray(e.truncated_fields) && e.truncated_fields.includes("content")) {
      events.push({ kind: "turn", turn: { role: "user", text: "", truncated: true, ts } });
      const usage = usageAtIndex.get(i);
      if (usage) events.push({ kind: "usage", usage });
      continue;
    }
    if (e.isCompactSummary === true || e.type === "summary") {
      // A generated summary can quote private material from before an upgrade.
      const compactText = "Context compacted";
      events.push({
        kind: "turn",
        turn: ts
          ? { role: "compaction", text: compactText, ts }
          : { role: "compaction", text: compactText },
      });
      continue;
    }

    const type = e.type;
    if (type !== "user" && type !== "assistant") continue;
    const message = e.message;
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role !== "user" && role !== "assistant") continue;

    if (role === "assistant") {
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (
            block &&
            typeof block === "object" &&
            block.type === "tool_use" &&
            typeof block.id === "string" &&
            typeof block.name === "string"
          ) {
            pending[block.id] = { name: block.name, ts };
          }
        }
      }

      const text = extractTextBlocks(message.content);
      if (text) {
        events.push({
          kind: "turn",
          turn: ts ? { role: "assistant", text, ts } : { role: "assistant", text },
        });
      }

      const usage = usageAtIndex.get(i);
      if (usage) {
        events.push({ kind: "usage", usage });
      }
      continue;
    }

    if (typeof message.content === "string") {
      const text = message.content.trim();
      if (text) {
        events.push({
          kind: "turn",
          turn: ts ? { role: "user", text, ts } : { role: "user", text },
        });
      }
    } else if (Array.isArray(message.content)) {
      const proseParts = [];
      const results = [];
      for (const block of message.content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          proseParts.push(block.text.trim());
        } else if (block.type === "tool_result") {
          const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const matched = toolUseId ? pending[toolUseId] : undefined;
          if (toolUseId) delete pending[toolUseId];
          const rawOutput = extractToolResultText(block.content);
          const isError = block.is_error === true;
          const crumb = formatToolBreadcrumb({
            toolName: matched?.name || "tool",
            ok: !isError,
            output: rawOutput,
            error: isError ? rawOutput.split("\n")[0]?.slice(0, 240) : undefined,
          });
          results.push({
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
      if (proseParts.length > 0) {
        const text = proseParts.join("\n");
        events.push({
          kind: "turn",
          turn: ts ? { role: "user", text, ts } : { role: "user", text },
        });
      }
      events.push(...results);
    }
  }

  return { events, pendingTools: pending, seenUsageIds: nextSeenIds };
}
