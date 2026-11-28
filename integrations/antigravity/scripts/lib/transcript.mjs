// Antigravity `Stop` adapter — transcript parsing + filtering (pure, testable).
//
// Node stdlib only (no deps). Parses Antigravity's append-only `transcript.jsonl`
// (or sibling `transcript_full.jsonl`):
//   - `source: "USER_EXPLICIT"`, `type: "USER_INPUT"` -> user prose (unwrapping
//     `<USER_REQUEST>...</USER_REQUEST>` first so quoted tags inside user text
//     survive intact).
//   - `source: "MODEL"`, `type: "PLANNER_RESPONSE"` with non-empty `content` ->
//     assistant prose (`thinking` and `tool_calls` are dropped).
//   - `GENERIC` (tool results), `SYSTEM_MESSAGE`, and non-`DONE` steps are skipped.
//   - Entries whose `content` is listed in `truncated_fields` fail closed: their
//     private state cannot be established, so they enter private mode and never ship.

/** The private-mode markers (AGENTS.md: never bypass private mode). */
export const PRIVATE_ON = "[librarian:private=on]";
export const PRIVATE_OFF = "[librarian:private=off]";

const LF = 0x0a;

/**
 * Find the byte offset just past the LAST complete line in a window Buffer.
 * Operates on bytes (not decoded string indices) so multibyte UTF-8 stays exact.
 *
 * @param {Buffer} buf
 * @returns {number}
 */
export function completeLineBytes(buf) {
  if (!buf || buf.length === 0) return 0;
  const lastLf = buf.lastIndexOf(LF);
  return lastLf === -1 ? 0 : lastLf + 1;
}

/**
 * Parse a complete-line chunk of append-only JSONL, counting invalid lines so
 * callers can hold the cursor rather than skipping past a corrupted private toggle.
 *
 * @param {string} chunk
 * @returns {{entries: Array<Record<string, unknown>>, invalidLines: number}}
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

/**
 * Convenience wrapper returning only parsed entries.
 *
 * @param {string} chunk
 * @returns {Array<Record<string, unknown>>}
 */
export function parseEntries(chunk) {
  return parseCompleteEntries(chunk).entries;
}

/**
 * Extract clean user prose from an Antigravity `USER_INPUT` content string.
 * Unwraps `<USER_REQUEST>...</USER_REQUEST>` BEFORE stripping metadata so user
 * prose that quotes `<ADDITIONAL_METADATA>` is preserved and any unknown trailing
 * harness tags after `</USER_REQUEST>` are dropped cleanly.
 *
 * @param {string} raw
 * @returns {string}
 */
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

/**
 * Map parsed Antigravity JSONL entries to prose-only user/assistant turns.
 * Entries with `truncated_fields` containing `"content"` emit a `truncated: true`
 * sentinel so `filterPrivateSpans` fails closed (never ships unverified turns).
 *
 * @param {Array<Record<string, unknown>>} entries
 * @returns {Array<{role:"user"|"assistant", text:string, ts?:string, truncated?:boolean}>}
 */
export function entriesToTurns(entries) {
  const turns = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (typeof e.status === "string" && e.status !== "DONE") continue;

    const isUser = e.source === "USER_EXPLICIT" && e.type === "USER_INPUT";
    const isAssistant = e.source === "MODEL" && e.type === "PLANNER_RESPONSE";
    if (!isUser && !isAssistant) continue;

    // Fail closed if Antigravity middle-truncated `content` — a `[librarian:private=on]`
    // marker could have been elided in the missing middle bytes.
    if (hasTruncatedContent(e)) {
      turns.push({ role: isUser ? "user" : "assistant", text: "", truncated: true });
      continue;
    }

    if (typeof e.content !== "string") continue;
    const text = isUser ? extractUserText(e.content) : e.content.trim();
    if (!text) continue;

    const turn = { role: isUser ? "user" : "assistant", text };
    if (typeof e.created_at === "string") turn.ts = e.created_at;
    turns.push(turn);
  }
  return turns;
}

/**
 * Forward-only private-span filter. Any turn while a `[librarian:private=on]`
 * span is open — plus toggle-marker turns and truncated-content turns (fail-closed)
 * — is skipped.
 *
 * @param {Array<{role:string,text:string,ts?:string,truncated?:boolean}>} turns
 * @param {{startPrivate:boolean}} opts
 * @returns {{kept:Array<{role:string,text:string,ts?:string}>, endPrivate:boolean}}
 */
export function filterPrivateSpans(turns, { startPrivate }) {
  let priv = Boolean(startPrivate);
  const kept = [];
  for (const turn of turns) {
    if (turn.truncated) {
      // Cannot establish whether the elided middle toggled private mode: fail closed.
      priv = true;
      continue;
    }
    const text = turn.text;
    const hasOn = text.includes(PRIVATE_ON);
    const hasOff = text.includes(PRIVATE_OFF);
    const isMarkerTurn = hasOn || hasOff;

    if (hasOn || hasOff) {
      const onAt = hasOn ? text.lastIndexOf(PRIVATE_ON) : -1;
      const offAt = hasOff ? text.lastIndexOf(PRIVATE_OFF) : -1;
      priv = onAt > offAt;
    }

    if (priv || isMarkerTurn) continue;
    kept.push(turn);
  }
  return { kept, endPrivate: priv };
}

/**
 * Build the uniform, harness-agnostic `/transcript` delta payload.
 *
 * @param {{conversationId:string, seq:number, turns:Array<unknown>, ended?:boolean, project?:string|null}} input
 */
export function buildPayload({ conversationId, seq, turns, ended, project }) {
  /** @type {Record<string, unknown>} */
  const payload = {
    conv_id: conversationId,
    harness: "antigravity",
    seq,
    turns,
  };
  if (ended) payload.ended = true;
  if (project) payload.project = project;
  return payload;
}
