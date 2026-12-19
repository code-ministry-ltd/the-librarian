// Optional bounded session titler + 2-line summary generator (spec §6).
//
// Builds a deterministic sampled skeleton capped at 8,000 chars (~2,000 tokens),
// independent of session length, and calls an injected `LlmClient` once with a
// hard ~120-token output cap to produce `title` (<=70 chars) + `summary` (<=240 chars).
// When `llmClient` is omitted (zero-AI mode), cleanly falls back to `first_prompt`.

import type { SqlDb, SqlRow } from "./db/types.js";

export const TITLER_MAX_SKELETON_CHARS = 8_000;
export const TITLER_MAX_TITLE_CHARS = 70;
export const TITLER_MAX_SUMMARY_CHARS = 240;
export const TITLER_MAX_OUTPUT_TOKENS = 120;
export const TITLER_MAX_MIDDLE_PROMPTS = 15;
export const TITLER_MAX_TOUCHED_ITEMS = 15;

export interface LlmClient {
  complete(request: {
    system: string;
    prompt: string;
    maxTokens: number;
  }): Promise<{ text: string }>;
}

export interface SessionTitleOutput {
  title: string;
  summary: string | null;
  source: "llm" | "fallback";
  skeletonChars: number;
}

const TITLER_SYSTEM_PROMPT = [
  "You title coding-agent conversation sessions for a developer's search index.",
  'Reply with ONLY a compact JSON object: {"title": "...", "summary": "..."}.',
  `Rules: title must be concrete, specific, and <= ${TITLER_MAX_TITLE_CHARS} characters (no quotes or markdown).`,
  `summary must be 1-2 short plain-text sentences <= ${TITLER_MAX_SUMMARY_CHARS} characters stating what was accomplished or investigated.`,
].join("\n");

interface SessionMetaForTitle extends SqlRow {
  id: string;
  harness: string;
  project: string | null;
  machine: string | null;
  started_at: string;
  ended_at: string | null;
  turn_count: number;
  first_prompt: string | null;
}

interface TurnForSkeleton extends SqlRow {
  seq: number;
  role: string;
  text: string;
  tool_name: string | null;
  tool_ok: number | null;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function clampText(text: string, maxChars: number): string {
  const clean = collapseWhitespace(text);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function extractTouchedLabels(toolTurns: readonly TurnForSkeleton[]): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];

  for (const t of toolTurns) {
    const firstLine = (t.text.split("\n")[0] ?? "").trim();
    const label = firstLine
      ? clampText(firstLine, 70)
      : t.tool_name
        ? `${t.tool_name}(${t.tool_ok === 0 ? "error" : "ok"})`
        : "";
    if (!label || seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
    if (labels.length >= TITLER_MAX_TOUCHED_ITEMS) break;
  }

  return labels;
}

function sampleEvenly<T>(items: readonly T[], maxCount: number): T[] {
  if (items.length <= maxCount) return [...items];
  const out: T[] = [];
  const step = (items.length - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i++) {
    out.push(items[Math.round(i * step)]!);
  }
  return out;
}

function formatDurationMinutes(startedAt: string, endedAt: string | null): string {
  if (!endedAt) return "active";
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return "unknown";
  const mins = Math.round((endMs - startMs) / 60_000);
  if (mins < 1) return "<1m";
  return `${mins}m`;
}

function buildSkeletonFromSession(db: SqlDb, session: SessionMetaForTitle): string {
  const userTurns = db.queryReadOnly<TurnForSkeleton>(
    `SELECT seq, role, substr(text, 1, 800) AS text, tool_name, tool_ok
     FROM turns
     WHERE session_id = ? AND role = 'user'
     ORDER BY seq ASC`,
    [session.id],
  ).rows;

  const firstAssistant = db.queryReadOnly<TurnForSkeleton>(
    `SELECT seq, role, substr(text, 1, 700) AS text, tool_name, tool_ok
     FROM turns
     WHERE session_id = ? AND role = 'assistant'
     ORDER BY seq ASC
     LIMIT 1`,
    [session.id],
  ).rows[0];

  const lastAssistant = db.queryReadOnly<TurnForSkeleton>(
    `SELECT seq, role, substr(text, 1, 950) AS text, tool_name, tool_ok
     FROM turns
     WHERE session_id = ? AND role = 'assistant'
     ORDER BY seq DESC
     LIMIT 1`,
    [session.id],
  ).rows[0];

  const toolTurns = db.queryReadOnly<TurnForSkeleton>(
    `SELECT seq, role, substr(text, 1, 160) AS text, tool_name, tool_ok
     FROM turns
     WHERE session_id = ? AND role = 'tool'
     ORDER BY seq ASC
     LIMIT 60`,
    [session.id],
  ).rows;

  const touched = extractTouchedLabels(toolTurns);

  // 1. Metadata section (preserve line breaks; clamp each line individually)
  const metaLines = [
    `# Session Metadata`,
    clampText(
      `harness=${session.harness} project=${session.project ?? "none"} machine=${session.machine ?? "unknown"} turns=${session.turn_count} duration=${formatDurationMinutes(session.started_at, session.ended_at)}`,
      320,
    ),
  ];
  if (touched.length > 0) {
    metaLines.push(clampText(`touched: ${touched.join(" | ")}`, 460));
  }
  const metaBlock = metaLines.join("\n");

  // 2. Opening section (~2,200 chars max): first 2 user prompts + first assistant reply.
  const openingUsers = userTurns.slice(0, 2);
  const openingLines = ["# Opening"];
  for (const u of openingUsers) {
    openingLines.push(`[user #${u.seq}] ${clampText(u.text, 750)}`);
  }
  if (firstAssistant) {
    openingLines.push(`[assistant #${firstAssistant.seq}] ${clampText(firstAssistant.text, 650)}`);
  }
  const openingBlock = openingLines.join("\n");

  // 3. Closing section (~2,500 chars max): last 2 user turns (deduped against opening) + final assistant reply.
  const openingSeqs = new Set(openingUsers.map((u) => u.seq));
  const closingUsers = userTurns.slice(-2).filter((u) => !openingSeqs.has(u.seq));
  const closingSeqs = new Set(closingUsers.map((u) => u.seq));

  const closingLines = ["# Closing"];
  for (const u of closingUsers) {
    closingLines.push(`[user #${u.seq}] ${clampText(u.text, 750)}`);
  }
  if (lastAssistant && lastAssistant.seq !== firstAssistant?.seq) {
    closingLines.push(`[assistant #${lastAssistant.seq}] ${clampText(lastAssistant.text, 900)}`);
  }
  const closingBlock = closingLines.length > 1 ? closingLines.join("\n") : "";

  // 4. Middle user prompts (~2,200 chars max): evenly sampled if >15.
  const middleCandidates = userTurns.filter(
    (u) => !openingSeqs.has(u.seq) && !closingSeqs.has(u.seq),
  );
  const middleSample = sampleEvenly(middleCandidates, TITLER_MAX_MIDDLE_PROMPTS);
  const middleLines = ["# Middle User Prompts"];
  for (const u of middleSample) {
    middleLines.push(`[user #${u.seq}] ${clampText(u.text, 145)}`);
  }
  const middleBlock = middleLines.length > 1 ? middleLines.join("\n") : "";

  const combined = [metaBlock, openingBlock, middleBlock, closingBlock]
    .filter(Boolean)
    .join("\n\n");

  if (combined.length <= TITLER_MAX_SKELETON_CHARS) {
    return combined;
  }
  return `${combined.slice(0, TITLER_MAX_SKELETON_CHARS - 1)}…`;
}

/**
 * Deterministically build a sampled transcript skeleton guaranteed to fit within
 * `TITLER_MAX_SKELETON_CHARS` (8,000 chars / ~2,000 tokens), regardless of total
 * session length:
 *   1. Metadata + up to 15 deduped files/commands touched
 *   2. Opening: first 2 user prompts + first assistant reply
 *   3. Middle user prompts: up to 15 evenly sampled prompts (~150 chars each)
 *   4. Closing: last 2 user prompts + final assistant reply
 */
export function buildSessionSkeleton(db: SqlDb, sessionId: string): string | null {
  const session = db.queryReadOnly<SessionMetaForTitle>(
    `SELECT id, harness, project, machine, started_at, ended_at, turn_count, first_prompt
     FROM sessions WHERE id = ?`,
    [sessionId],
  ).rows[0];
  if (!session) return null;
  return buildSkeletonFromSession(db, session);
}

/**
 * Parse the single-call LLM JSON response (`{"title": "...", "summary": "..."}`),
 * tolerating markdown code fences and strictly clamping lengths.
 */
export function parseTitlerResponse(rawText: string): { title: string; summary: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Extract JSON object even if wrapped in ```json ... ``` fences.
  const fenceStart = trimmed.indexOf("```");
  const fenceEnd = fenceStart < 0 ? -1 : trimmed.indexOf("```", fenceStart + 3);
  const candidate = fenceEnd < 0 ? trimmed : trimmed.slice(fenceStart + 3, fenceEnd);
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;
  const rawTitle = typeof obj.title === "string" ? collapseWhitespace(obj.title) : "";
  const rawSummary = typeof obj.summary === "string" ? collapseWhitespace(obj.summary) : "";
  if (!rawTitle) return null;

  return {
    title: clampText(rawTitle, TITLER_MAX_TITLE_CHARS),
    summary: rawSummary ? clampText(rawSummary, TITLER_MAX_SUMMARY_CHARS) : "",
  };
}

/**
 * Title and optionally summarize a settled session.
 * - With `llmClient`: builds the <=8,000-char skeleton, makes ONE bounded call
 *   (`maxTokens: 120`), persists `title`, `summary`, and `settled_at`.
 * - Without `llmClient` (or on LLM error/malformed response): falls back cleanly
 *   to `first_prompt` (<=70 chars) and marks `settled_at`.
 */
export async function titleSession(
  db: SqlDb,
  sessionId: string,
  options: {
    llmClient?: LlmClient | null | undefined;
    nowIso?: string | undefined;
  } = {},
): Promise<SessionTitleOutput | null> {
  const session = db.queryReadOnly<SessionMetaForTitle>(
    `SELECT id, harness, project, machine, started_at, ended_at, turn_count, first_prompt
     FROM sessions WHERE id = ?`,
    [sessionId],
  ).rows[0];
  if (!session) return null;

  const nowIso = options.nowIso ?? new Date().toISOString();
  const fallbackTitle = session.first_prompt
    ? clampText(session.first_prompt, TITLER_MAX_TITLE_CHARS)
    : `${session.harness} session`;

  if (!options.llmClient) {
    db.exec(`UPDATE sessions SET settled_at = COALESCE(settled_at, ?) WHERE id = ?`, [
      nowIso,
      sessionId,
    ]);
    return {
      title: fallbackTitle,
      summary: null,
      source: "fallback",
      skeletonChars: 0,
    };
  }

  const skeleton = buildSkeletonFromSession(db, session);

  let parsed: { title: string; summary: string } | null;
  try {
    const resp = await options.llmClient.complete({
      system: TITLER_SYSTEM_PROMPT,
      prompt: skeleton,
      maxTokens: TITLER_MAX_OUTPUT_TOKENS,
    });
    parsed = parseTitlerResponse(resp.text);
  } catch {
    parsed = null;
  }

  if (!parsed) {
    db.exec(`UPDATE sessions SET settled_at = COALESCE(settled_at, ?) WHERE id = ?`, [
      nowIso,
      sessionId,
    ]);
    return {
      title: fallbackTitle,
      summary: null,
      source: "fallback",
      skeletonChars: skeleton.length,
    };
  }

  const summaryToStore = parsed.summary.length > 0 ? parsed.summary : null;
  db.exec(
    `UPDATE sessions SET title = ?, summary = ?, settled_at = COALESCE(settled_at, ?) WHERE id = ?`,
    [parsed.title, summaryToStore, nowIso, sessionId],
  );

  return {
    title: parsed.title,
    summary: summaryToStore,
    source: "llm",
    skeletonChars: skeleton.length,
  };
}
