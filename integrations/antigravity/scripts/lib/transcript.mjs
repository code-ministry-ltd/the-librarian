// Antigravity `Stop` adapter — transcript parsing + filtering (pure, testable).
//
// Node stdlib only (no deps). Parses Antigravity's append-only `transcript.jsonl`:
//   - `source: "USER_EXPLICIT"`, `type: "USER_INPUT"` -> user prose (unwrapping
//     `<USER_REQUEST>...</USER_REQUEST>` and dropping `<ADDITIONAL_METADATA>` /
//     `<USER_SETTINGS_CHANGE>`).
//   - `source: "MODEL"`, `type: "PLANNER_RESPONSE"` with non-empty `content` ->
//     assistant prose (`thinking` and `tool_calls` are dropped).
//   - `GENERIC` (tool results), `SYSTEM_MESSAGE`, and malformed lines are skipped.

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
 * Parse a chunk of append-only JSONL into entry objects. Malformed or partial
 * lines are silently skipped rather than thrown.
 *
 * @param {string} chunk
 * @returns {Array<Record<string, unknown>>}
 */
export function parseEntries(chunk) {
  const entries = [];
  for (const line of chunk.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Partial trailing line mid-write or corrupt JSON — skip fail-soft.
    }
  }
  return entries;
}

/**
 * Extract clean user prose from an Antigravity `USER_INPUT` content string:
 * strip harness-injected `<ADDITIONAL_METADATA>` and `<USER_SETTINGS_CHANGE>`
 * blocks, then unwrap outer `<USER_REQUEST>...</USER_REQUEST>` tags if present.
 *
 * @param {string} raw
 * @returns {string}
 */
export function extractUserText(raw) {
  let cleaned = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();

  if (cleaned.startsWith("<USER_REQUEST>") && cleaned.endsWith("</USER_REQUEST>")) {
    cleaned = cleaned.slice("<USER_REQUEST>".length, -"</USER_REQUEST>".length).trim();
  }
  return cleaned;
}

/**
 * Map parsed Antigravity JSONL entries to prose-only user/assistant turns.
 *
 * @param {Array<Record<string, unknown>>} entries
 * @returns {Array<{role:"user"|"assistant", text:string, ts?:string}>}
 */
export function entriesToTurns(entries) {
  const turns = [];
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;

    let role = null;
    let text = "";
    if (e.source === "USER_EXPLICIT" && e.type === "USER_INPUT" && typeof e.content === "string") {
      role = "user";
      text = extractUserText(e.content);
    } else if (
      e.source === "MODEL" &&
      e.type === "PLANNER_RESPONSE" &&
      typeof e.content === "string"
    ) {
      role = "assistant";
      text = e.content.trim();
    } else {
      continue;
    }

    if (!text) continue;
    const turn = { role, text };
    if (typeof e.created_at === "string") turn.ts = e.created_at;
    turns.push(turn);
  }
  return turns;
}

/**
 * Forward-only private-span filter. Any turn while a `[librarian:private=on]`
 * span is open — plus the toggle-marker turns themselves — is skipped.
 *
 * @param {Array<{role:string,text:string,ts?:string}>} turns
 * @param {{startPrivate:boolean}} opts
 * @returns {{kept:Array<{role:string,text:string,ts?:string}>, endPrivate:boolean}}
 */
export function filterPrivateSpans(turns, { startPrivate }) {
  let priv = Boolean(startPrivate);
  const kept = [];
  for (const turn of turns) {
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
