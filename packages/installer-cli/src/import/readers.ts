// Transcript readers for `librarian import` (spec 079 §4). One per harness, each reading
// the harness's own history on THIS machine and producing the same turns, conversation
// id and project label its live capture hook would have sent — so the server's ledger
// recognises a conversation whichever way it arrived.
//
// Every reader is fail-soft: an unreadable file or database is reported and skipped,
// never fatal. What is never imported, mirroring live capture:
//   - tool calls, tool output and the model's reasoning (prose only);
//   - subagent / sidechain conversations;
//   - compaction recaps (Claude `isCompactSummary`, OpenCode `summary: true`, Hermes
//     `_compressed_summary`) — they only repeat what was said;
//   - anything inside a `[librarian:private=on]` … `[librarian:private=off]` span.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/** The environment variables the readers honour (XDG_DATA_HOME, HERMES_HOME, AVN_HOME, DSH_HOME). */
export type Env = Record<string, string | undefined>;

export type HarnessId =
  "claude" | "codex" | "opencode" | "pi" | "hermes" | "antigravity" | "aeven" | "deepseek-harness";
export const IMPORT_HARNESSES: readonly HarnessId[] = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "hermes",
  "antigravity",
  "aeven",
  "deepseek-harness",
];

export interface Turn {
  role: "user" | "assistant";
  text: string;
  ts: string;
}

export interface Conversation {
  harness: HarnessId;
  convId: string;
  /** ISO-8601 time of the last turn. */
  endedAt: string;
  project?: string;
  turns: Turn[];
}

export interface ReadResult {
  conversations: Conversation[];
  /** Files or databases that couldn't be read, with why. */
  problems: string[];
  /** Where this harness keeps its history (for the summary), or null if absent. */
  source: string | null;
}

const PRIVATE_ON = "[librarian:private=on]";
const PRIVATE_OFF = "[librarian:private=off]";

/** Drop private spans exactly as the live adapters do (marker turns included). */
export function filterPrivate(turns: Turn[]): Turn[] {
  let priv = false;
  const kept: Turn[] = [];
  for (const turn of turns) {
    const hasOn = turn.text.includes(PRIVATE_ON);
    const hasOff = turn.text.includes(PRIVATE_OFF);
    if (hasOn || hasOff) {
      const onAt = hasOn ? turn.text.lastIndexOf(PRIVATE_ON) : -1;
      const offAt = hasOff ? turn.text.lastIndexOf(PRIVATE_OFF) : -1;
      priv = onAt > offAt;
      continue;
    }
    if (!priv) kept.push(turn);
  }
  return kept;
}

/** The live adapters' project rule: nearest `.git` ancestor's folder name, else the folder. */
export function deriveProject(cwd: string | undefined): string | undefined {
  if (!cwd || !path.isAbsolute(cwd)) return undefined;
  try {
    let dir = path.resolve(cwd);
    for (;;) {
      if (fs.existsSync(path.join(dir, ".git")))
        return path.basename(dir).slice(0, 200) || undefined;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return path.basename(path.resolve(cwd)).slice(0, 200) || undefined;
  } catch {
    return undefined;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function textBlocks(content: unknown, type: string): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { text: string } => isRecord(b) && b.type === type && typeof b.text === "string",
    )
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function toIso(value: unknown): string | null {
  if (typeof value === "string" && Number.isFinite(Date.parse(value)))
    return new Date(value).toISOString();
  if (typeof value === "number" && Number.isFinite(value)) {
    // Seconds (Hermes) vs milliseconds (Pi, OpenCode).
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  return null;
}

function jsonLines(file: string): unknown[] {
  const out: unknown[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn last line (the harness was mid-write) is skipped
    }
  }
  return out;
}

function listFiles(dir: string, match: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && match(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** Turn a reader's raw turns into a Conversation, or null when there's no exchange. */
function finish(
  harness: HarnessId,
  convId: string,
  raw: Turn[],
  project: string | undefined,
): Conversation | null {
  const turns = filterPrivate(raw);
  if (!turns.some((t) => t.role === "user") || !turns.some((t) => t.role === "assistant"))
    return null;
  const endedAt = turns.reduce((max, t) => (t.ts > max ? t.ts : max), turns[0]!.ts);
  return { harness, convId, endedAt, ...(project ? { project } : {}), turns };
}

// ── Claude Code: ~/.claude/projects/<folder>/<session_id>.jsonl ────────────────

export function readClaude(home: string): ReadResult {
  const root = path.join(home, ".claude", "projects");
  if (!fs.existsSync(root)) return { conversations: [], problems: [], source: null };
  const conversations: Conversation[] = [];
  const problems: string[] = [];
  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const dir = path.join(root, dirent.name);
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue; // top-level sessions only (subagents live deeper)
      const file = path.join(dir, name);
      try {
        const turns: Turn[] = [];
        let cwd: string | undefined;
        for (const e of jsonLines(file)) {
          if (!isRecord(e)) continue;
          if (e.isSidechain === true || e.isMeta === true || e.isCompactSummary === true) continue;
          if (e.type !== "user" && e.type !== "assistant") continue;
          const message = e.message;
          if (!isRecord(message)) continue;
          if (typeof e.cwd === "string" && !cwd) cwd = e.cwd;
          const ts = toIso(e.timestamp);
          if (!ts) continue;
          if (message.role === "user") {
            // A string is the prompt; an array is tool plumbing.
            const text = typeof message.content === "string" ? message.content.trim() : "";
            if (text) turns.push({ role: "user", text, ts });
          } else if (message.role === "assistant") {
            const text = textBlocks(message.content, "text");
            if (text) turns.push({ role: "assistant", text, ts });
          }
        }
        const c = finish("claude", name.slice(0, -".jsonl".length), turns, deriveProject(cwd));
        if (c) conversations.push(c);
      } catch (error) {
        problems.push(`${file}: ${(error as Error).message}`);
      }
    }
  }
  return { conversations, problems, source: root };
}

// ── Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl ────────────────────────

export function readCodex(home: string): ReadResult {
  const root = path.join(home, ".codex", "sessions");
  if (!fs.existsSync(root)) return { conversations: [], problems: [], source: null };
  const conversations: Conversation[] = [];
  const problems: string[] = [];
  for (const file of listFiles(root, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
    try {
      let convId: string | undefined;
      let cwd: string | undefined;
      let subagent = false;
      const turns: Turn[] = [];
      for (const e of jsonLines(file)) {
        if (!isRecord(e) || !isRecord(e.payload)) continue;
        const p = e.payload;
        if (e.type === "session_meta") {
          if (typeof p.id === "string") convId ??= p.id;
          if (typeof p.cwd === "string") cwd ??= p.cwd;
          if (isRecord(p.source) && "subagent" in p.source) subagent = true;
          continue;
        }
        const ts = toIso(e.timestamp);
        if (!ts) continue;
        if (e.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") {
          const text = p.message.trim();
          if (text) turns.push({ role: "user", text, ts });
        } else if (e.type === "response_item" && p.type === "message" && p.role === "assistant") {
          const text = textBlocks(p.content, "output_text");
          if (text) turns.push({ role: "assistant", text, ts });
        }
      }
      if (subagent || !convId) continue;
      const c = finish("codex", convId, turns, deriveProject(cwd));
      if (c) conversations.push(c);
    } catch (error) {
      problems.push(`${file}: ${(error as Error).message}`);
    }
  }
  return { conversations, problems, source: root };
}

// ── Pi: ~/.pi/agent/sessions/<folder>/<ts>_<id>.jsonl ──────────────────────────

export function readPi(home: string): ReadResult {
  const root = path.join(home, ".pi", "agent", "sessions");
  if (!fs.existsSync(root)) return { conversations: [], problems: [], source: null };
  const conversations: Conversation[] = [];
  const problems: string[] = [];
  for (const file of listFiles(root, (n) => n.endsWith(".jsonl"))) {
    try {
      let convId: string | undefined;
      let cwd: string | undefined;
      const turns: Turn[] = [];
      for (const e of jsonLines(file)) {
        if (!isRecord(e)) continue;
        if (e.type === "session") {
          if (typeof e.id === "string") convId ??= e.id;
          if (typeof e.cwd === "string") cwd ??= e.cwd;
          continue;
        }
        if (e.type !== "message" || !isRecord(e.message)) continue;
        const m = e.message;
        // compactionSummary / branchSummary / toolResult roles are not conversation.
        if (m.role !== "user" && m.role !== "assistant") continue;
        const ts = toIso(m.timestamp) ?? toIso(e.timestamp);
        if (!ts) continue;
        const text = textBlocks(m.content, "text");
        if (text) turns.push({ role: m.role, text, ts });
      }
      if (!convId) continue;
      const c = finish("pi", convId, turns, deriveProject(cwd));
      if (c) conversations.push(c);
    } catch (error) {
      problems.push(`${file}: ${(error as Error).message}`);
    }
  }
  return { conversations, problems, source: root };
}

// ── SQLite (OpenCode, Hermes): node:sqlite, read-only ──────────────────────────

interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
}

async function openReadOnly(file: string): Promise<SqliteDb> {
  // node:sqlite is built in from Node 22.13 / 23.4. Loaded lazily so the rest of the CLI
  // never depends on it.
  const { DatabaseSync } = (await import("node:sqlite")) as unknown as {
    DatabaseSync: new (p: string, o: { readOnly: boolean }) => SqliteDb;
  };
  return new DatabaseSync(file, { readOnly: true });
}

function columns(db: SqliteDb, table: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((r) => String(r.name)),
  );
}

// ── OpenCode: ~/.local/share/opencode/opencode.db ──────────────────────────────
// Tables (v1.x): session(id, parent_id, directory, …), message(id, session_id,
// time_created, data JSON), part(id, message_id, session_id, time_created, data JSON).

export async function readOpenCode(home: string, env: Env = {}): Promise<ReadResult> {
  const dataHome = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const file = path.join(dataHome, "opencode", "opencode.db");
  if (!fs.existsSync(file)) return { conversations: [], problems: [], source: null };
  const conversations: Conversation[] = [];
  const problems: string[] = [];
  let db: SqliteDb;
  try {
    db = await openReadOnly(file);
  } catch (error) {
    return { conversations, problems: [`${file}: ${(error as Error).message}`], source: file };
  }
  try {
    const sessionCols = columns(db, "session");
    if (
      !sessionCols.has("id") ||
      !columns(db, "message").has("data") ||
      !columns(db, "part").has("data")
    ) {
      return {
        conversations,
        problems: [`${file}: this OpenCode version's database layout isn't one the importer knows`],
        source: file,
      };
    }
    const sessions = db
      .prepare(
        `SELECT id, ${sessionCols.has("directory") ? "directory" : "NULL AS directory"}, ${sessionCols.has("parent_id") ? "parent_id" : "NULL AS parent_id"} FROM session`,
      )
      .all();
    const messages = db.prepare(
      "SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, id",
    );
    const parts = db.prepare(
      "SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id",
    );
    for (const s of sessions) {
      if (s.parent_id) continue; // a subagent's session
      const id = String(s.id);
      try {
        const textByMessage = new Map<string, string[]>();
        for (const p of parts.all(id)) {
          const data = JSON.parse(String(p.data)) as unknown;
          if (
            !isRecord(data) ||
            data.type !== "text" ||
            data.synthetic === true ||
            typeof data.text !== "string"
          )
            continue;
          const list = textByMessage.get(String(p.message_id)) ?? [];
          list.push(data.text);
          textByMessage.set(String(p.message_id), list);
        }
        const turns: Turn[] = [];
        for (const m of messages.all(id)) {
          const info = JSON.parse(String(m.data)) as unknown;
          if (!isRecord(info)) continue;
          if (info.role !== "user" && info.role !== "assistant") continue;
          if (info.summary === true) continue; // the compaction recap
          const created = isRecord(info.time) ? info.time.created : m.time_created;
          const ts = toIso(created);
          const text = (textByMessage.get(String(m.id)) ?? []).join("\n").trim();
          if (ts && text) turns.push({ role: info.role, text, ts });
        }
        const c = finish(
          "opencode",
          id,
          turns,
          deriveProject(typeof s.directory === "string" ? s.directory : undefined),
        );
        if (c) conversations.push(c);
      } catch (error) {
        problems.push(`OpenCode session ${id}: ${(error as Error).message}`);
      }
    }
  } finally {
    db.close();
  }
  return { conversations, problems, source: file };
}

// ── Hermes: ~/.hermes/state.db ─────────────────────────────────────────────────
// Tables: sessions(id, parent_session_id, git_repo_root, …), messages(session_id,
// role, content, timestamp REAL seconds, _compressed_summary, …).

export async function readHermes(home: string, env: Env = {}): Promise<ReadResult> {
  const file = path.join(env.HERMES_HOME || path.join(home, ".hermes"), "state.db");
  if (!fs.existsSync(file)) return { conversations: [], problems: [], source: null };
  const conversations: Conversation[] = [];
  const problems: string[] = [];
  let db: SqliteDb;
  try {
    db = await openReadOnly(file);
  } catch (error) {
    return { conversations, problems: [`${file}: ${(error as Error).message}`], source: file };
  }
  try {
    const sessionCols = columns(db, "sessions");
    const messageCols = columns(db, "messages");
    if (!sessionCols.has("id") || !messageCols.has("content") || !messageCols.has("timestamp")) {
      return {
        conversations,
        problems: [`${file}: this Hermes version's database layout isn't one the importer knows`],
        source: file,
      };
    }
    const repo = sessionCols.has("git_repo_root") ? "git_repo_root" : "NULL AS git_repo_root";
    const sessions = db.prepare(`SELECT id, ${repo} FROM sessions`).all();
    const compressed = messageCols.has("_compressed_summary") ? "AND _compressed_summary = 0" : "";
    const messages = db.prepare(
      `SELECT role, content, timestamp FROM messages WHERE session_id = ? AND role IN ('user','assistant') ${compressed} ORDER BY timestamp, id`,
    );
    for (const s of sessions) {
      const id = String(s.id);
      try {
        const turns: Turn[] = [];
        for (const m of messages.all(id)) {
          const ts = toIso(m.timestamp);
          const text = typeof m.content === "string" ? m.content.trim() : "";
          if (ts && text && (m.role === "user" || m.role === "assistant")) {
            turns.push({ role: m.role, text, ts });
          }
        }
        // Hermes sends a project only inside a git repo (spec 078).
        const project =
          typeof s.git_repo_root === "string" && s.git_repo_root
            ? path.basename(s.git_repo_root)
            : undefined;
        const c = finish("hermes", id, turns, project);
        if (c) conversations.push(c);
      } catch (error) {
        problems.push(`Hermes session ${id}: ${(error as Error).message}`);
      }
    }
  } finally {
    db.close();
  }
  return { conversations, problems, source: file };
}

// ── Google Antigravity: ~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<id> ──
//
// Platform notes:
//   - Prefers `transcript_full.jsonl` over `transcript.jsonl` because Antigravity
//     middle-truncates `content` >4 KiB in `transcript.jsonl`. Any remaining
//     `USER_INPUT` / `PLANNER_RESPONSE` entry with `"content"` in `truncated_fields`
//     fails closed by injecting `[librarian:private=on]` so an elided private toggle
//     can never leak subsequent turns.
//   - Antigravity stores subagents in sibling `brain/<uuid>/` directories whose
//     initial prompt is `source: "SYSTEM", type: "SYSTEM_MESSAGE"` (no `USER_EXPLICIT`
//     `USER_INPUT`), so `finish()` drops them cleanly.
//   - Antigravity does not persist workspace `cwd` inside `transcript.jsonl`, so
//     imported Antigravity conversations carry no `project` label (unlike live `Stop`
//     capture, which receives `cwd` on the hook payload).

const ANTIGRAVITY_PRODUCTS = ["antigravity-cli", "antigravity", "antigravity-ide"] as const;

function unwrapAntigravityUserText(raw: string): string {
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

function isNonEmptyFile(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function findAntigravityTranscript(convDir: string): string | null {
  const candidates = [
    path.join(convDir, ".system_generated", "logs", "transcript_full.jsonl"),
    path.join(convDir, ".system_generated", "logs", "transcript.jsonl"),
    path.join(convDir, "transcript_full.jsonl"),
    path.join(convDir, "transcript.jsonl"),
  ];
  for (const candidate of candidates) {
    if (isNonEmptyFile(candidate)) return candidate;
  }
  // If a candidate exists as a file but stat/read fails later, return it so problems[] reports it.
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

export function readAntigravity(home: string): ReadResult {
  const roots = ANTIGRAVITY_PRODUCTS.map((p) => path.join(home, ".gemini", p, "brain")).filter(
    (dir) => fs.existsSync(dir),
  );
  if (roots.length === 0) return { conversations: [], problems: [], source: null };

  const conversations: Conversation[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      problems.push(`${root}: ${(error as Error).message}`);
      continue;
    }
    for (const dirent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!dirent.isDirectory()) continue;
      const convId = dirent.name;
      if (seen.has(convId)) continue;
      const file = findAntigravityTranscript(path.join(root, convId));
      if (!file) continue;

      try {
        const turns: Turn[] = [];
        for (const raw of jsonLines(file)) {
          if (!isRecord(raw)) continue;
          if (typeof raw.status === "string" && raw.status !== "DONE") continue;
          const isUser = raw.source === "USER_EXPLICIT" && raw.type === "USER_INPUT";
          const isAssistant = raw.source === "MODEL" && raw.type === "PLANNER_RESPONSE";
          if (!isUser && !isAssistant) continue;
          const ts = toIso(raw.created_at);
          if (!ts) continue;

          if (Array.isArray(raw.truncated_fields) && raw.truncated_fields.includes("content")) {
            // Fail closed: elided middle bytes could contain `[librarian:private=on]`.
            turns.push({ role: isUser ? "user" : "assistant", text: PRIVATE_ON, ts });
            continue;
          }
          if (typeof raw.content !== "string") continue;
          const text = isUser ? unwrapAntigravityUserText(raw.content) : raw.content.trim();
          if (text) turns.push({ role: isUser ? "user" : "assistant", text, ts });
        }
        const c = finish("antigravity", convId, turns, undefined);
        if (c) {
          seen.add(convId);
          conversations.push(c);
        }
      } catch (error) {
        problems.push(`${file}: ${(error as Error).message}`);
      }
    }
  }

  return { conversations, problems, source: roots.join(", ") };
}

// ── Aeven & DeepSeek Harness: $AVN_HOME/sessions (~/.aeven/sessions) & $DSH_HOME/sessions (~/.dsh/sessions) ──
//
// Both Cordis harnesses use the same append-only JSONL session log layout:
//   <root>/<project-dir>/<session-dir>/session[.vN].jsonl[.zstd]
// Compressed logs store concatenated Zstandard frames (one header frame +
// append frames). We scan complete frame boundaries so a torn tail after a
// crash never hides the committed prefix, and select the numerically highest
// canonical generation per session directory.

const ZSTD_MAGIC = 0xfd2fb528;
const CORDIS_LOG_PATTERN = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

function scanCompleteZstdFrames(buf: Buffer): Array<[number, number]> {
  const frames: Array<[number, number]> = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 5) break;
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid Zstandard frame magic at byte ${offset}`);
    }
    offset += 4;
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved Zstandard header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeader = (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    if (buf.length - offset < remainingHeader) break;
    offset += remainingHeader;

    let complete = false;
    for (;;) {
      if (buf.length - offset < 3) break;
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03)
        throw new Error(`reserved Zstandard block type at byte ${offset - 3}`);
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buf.length - offset < payloadBytes) break;
      offset += payloadBytes;
      if (lastBlock) {
        if (checksum) {
          if (buf.length - offset < 4) break;
          offset += 4;
        }
        complete = true;
        break;
      }
    }
    if (!complete) break;
    frames.push([start, offset]);
  }
  return frames;
}

function readCordisLogText(file: string): string {
  if (!file.endsWith(".zstd")) return fs.readFileSync(file, "utf8");
  const decompress = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer })
    .zstdDecompressSync;
  if (typeof decompress !== "function") {
    throw new Error("Node.js >= 22.15 is required to decompress .jsonl.zstd session logs");
  }
  const raw = fs.readFileSync(file);
  const frames = scanCompleteZstdFrames(raw);
  const chunks: string[] = [];
  for (const [start, end] of frames) {
    chunks.push(decompress(raw.subarray(start, end)).toString("utf8"));
  }
  return chunks.join("");
}

function pickLatestCordisLog(dir: string): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  let best: { file: string; version: number; compressed: boolean } | null = null;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = CORDIS_LOG_PATTERN.exec(entry.name);
    if (!m) continue;
    const version = m[1] ? Number(m[1]) : 0;
    const compressed = Boolean(m[2]);
    if (
      !best ||
      version > best.version ||
      (version === best.version && !compressed && best.compressed)
    ) {
      best = { file: path.join(dir, entry.name), version, compressed };
    }
  }
  return best?.file ?? null;
}

function resolveCordisSessionsRoot(
  home: string,
  env: Env,
  envKey: "AVN_HOME" | "DSH_HOME",
  defaultDir: ".aeven" | ".dsh",
): string {
  const configured = env[envKey]?.trim();
  const base = configured
    ? configured === "~"
      ? home
      : configured.startsWith("~/") || configured.startsWith("~\\")
        ? path.join(home, configured.slice(2))
        : configured
    : path.join(home, defaultDir);
  return path.join(base, "sessions");
}

function readCordisSessions(
  harness: "aeven" | "deepseek-harness",
  home: string,
  env: Env,
  envKey: "AVN_HOME" | "DSH_HOME",
  defaultDir: ".aeven" | ".dsh",
): ReadResult {
  const root = resolveCordisSessionsRoot(home, env, envKey, defaultDir);
  if (!fs.existsSync(root)) return { conversations: [], problems: [], source: null };

  const conversations: Conversation[] = [];
  const problems: string[] = [];

  let projectDirs: fs.Dirent[];
  try {
    projectDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    return { conversations: [], problems: [`${root}: ${(error as Error).message}`], source: root };
  }

  for (const projEntry of projectDirs) {
    if (!projEntry.isDirectory() || projEntry.name.startsWith(".")) continue;
    const projPath = path.join(root, projEntry.name);
    let sessionDirs: fs.Dirent[];
    try {
      sessionDirs = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const sessEntry of sessionDirs) {
      if (!sessEntry.isDirectory() || sessEntry.name.startsWith(".")) continue;
      const logFile = pickLatestCordisLog(path.join(projPath, sessEntry.name));
      if (!logFile) continue;

      try {
        const text = readCordisLogText(logFile);
        const rawTurns: Array<Turn & { seq: number }> = [];
        let convId = sessEntry.name;
        let cwd: string | undefined;
        let isSubagent = false;

        for (const line of text.split("\n")) {
          if (!line.trim()) continue;
          let rec: unknown;
          try {
            rec = JSON.parse(line);
          } catch {
            continue;
          }
          if (!isRecord(rec)) continue;

          if (rec.type === "session") {
            if (rec.origin === "subagent") {
              isSubagent = true;
              break;
            }
            if (typeof rec.id === "string" && rec.id.trim()) convId = rec.id.trim();
            if (typeof rec.cwd === "string" && rec.cwd.trim()) cwd = rec.cwd.trim();
            continue;
          }

          if (rec.type === "session/rewind") {
            const data = rec.data;
            const rewindSeq = isRecord(data) && typeof data.seq === "number" ? data.seq : -1;
            if (rewindSeq >= 0) {
              for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
                if (rawTurns[i]!.seq >= rewindSeq) rawTurns.splice(i, 1);
              }
            }
            continue;
          }

          const seq = typeof rec.seq === "number" ? rec.seq : rawTurns.length;
          const ts = toIso(rec.time);
          if (!ts || !isRecord(rec.data)) continue;

          if (rec.type === "user/message") {
            const prose = textBlocks(rec.data.content, "text");
            if (!prose) continue;
            const source = isRecord(rec.data.source) ? rec.data.source : undefined;
            const kind = typeof source?.kind === "string" ? source.kind : undefined;
            if (kind !== undefined && kind !== "user") {
              // Preserve private-mode toggle markers injected by plugins without
              // importing ordinary synthetic plugin text.
              if (prose.includes(PRIVATE_ON) || prose.includes(PRIVATE_OFF)) {
                rawTurns.push({ seq, role: "user", text: prose, ts });
              }
              continue;
            }
            rawTurns.push({ seq, role: "user", text: prose, ts });
          } else if (rec.type === "assistant/message") {
            const msg = isRecord(rec.data.message) ? rec.data.message : undefined;
            const prose = textBlocks(msg?.content, "text");
            if (prose) rawTurns.push({ seq, role: "assistant", text: prose, ts });
          }
        }

        if (isSubagent) continue;
        const turns: Turn[] = rawTurns.map(({ role, text: t, ts }) => ({ role, text: t, ts }));
        const c = finish(harness, convId, turns, deriveProject(cwd));
        if (c) conversations.push(c);
      } catch (error) {
        problems.push(`${logFile}: ${(error as Error).message}`);
      }
    }
  }

  return { conversations, problems, source: root };
}

export function readAeven(home: string, env: Env = {}): ReadResult {
  return readCordisSessions("aeven", home, env, "AVN_HOME", ".aeven");
}

export function readDeepseekHarness(home: string, env: Env = {}): ReadResult {
  return readCordisSessions("deepseek-harness", home, env, "DSH_HOME", ".dsh");
}

export async function readHarness(
  harness: HarnessId,
  home: string,
  env: Env = {},
): Promise<ReadResult> {
  switch (harness) {
    case "claude":
      return readClaude(home);
    case "codex":
      return readCodex(home);
    case "pi":
      return readPi(home);
    case "opencode":
      return readOpenCode(home, env);
    case "hermes":
      return readHermes(home, env);
    case "antigravity":
      return readAntigravity(home);
    case "aeven":
      return readAeven(home, env);
    case "deepseek-harness":
      return readDeepseekHarness(home, env);
  }
}
