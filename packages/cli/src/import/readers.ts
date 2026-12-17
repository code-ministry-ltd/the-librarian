import { createCordisDecoder } from "./cordis-events.mjs";
import { extractAntigravityEvents } from "./antigravity.mjs";
import { extractClaudeEvents } from "./claude.mjs";
// Historical v2 transcript + tool-breadcrumb + token-usage readers for `librarian import`.
// Supports all 8 harnesses: Claude Code, Codex, OpenCode, Pi, Hermes, Antigravity,
// Aeven, and DeepSeek Harness.
//
// Invariants:
// - Client-side secret redaction via the live capture tracker.
// - Client-side `.librarianignore` filtering.
// - Client-side private-mode stripping: prose, tool breadcrumbs, project, and real
//   session_id are dropped inside `[librarian:private=on]` spans; anonymous SHA-256
//   `priv:<32hex>` usage events are preserved for token analytics.
// - Non-UUID session IDs are namespaced `<harness>:<machine>:<rawId>` so multi-machine
//   historical imports never collide, while UUID IDs stay canonical for idempotent merge.
// - Fail-soft: corrupt files or missing databases are recorded in `problems[]` and skipped.

import { readRecords, formatToolBreadcrumb, createPrivateTracker } from "./capture-helpers.mjs";
import type { CaptureEvent } from "./capture-helpers.mjs";
import { decodePiMessages } from "./pi.mjs";
import { decodeOpenCodeMessage } from "./opencode.mjs";
import { decodeCodexRecord, codexSessionId } from "./codex.mjs";

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { type TranscriptTurnInput, type UsageEventInput } from "@the-librarian/core";
import {
  ALL_HARNESSES,
  deriveProject,
  isProjectIgnored,
  resolveHome,
  resolveMachine,
  type HarnessId,
} from "../client-config.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RawImportEvent {
  readonly kind: "turn" | "usage";
  readonly turn?: {
    readonly role: "user" | "assistant" | "tool" | "compaction";
    readonly text: string;
    readonly ts: string;
    readonly tool_name?: string | undefined;
    readonly tool_ok?: 0 | 1 | undefined;
    readonly truncated?: boolean | undefined;
  };
  readonly usage?: UsageEventInput;
}

export interface ImportedConversation {
  readonly authoritative?: boolean;
  readonly harness: HarnessId;
  readonly convId: string;
  readonly machine: string;
  readonly project?: string | undefined;
  readonly endedAt: string;
  readonly publicTurns: readonly TranscriptTurnInput[];
  readonly publicUsage: readonly UsageEventInput[];
  readonly privateUsage: readonly UsageEventInput[];
}

interface HarnessReadResult {
  readonly harness: HarnessId;
  readonly conversations: readonly ImportedConversation[];
  readonly skippedIgnored: number;
  readonly problems: readonly string[];
  readonly source: string | null;
}

interface ReadHarnessOptions {
  readonly home?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly machine?: string | undefined;
  readonly since?: string | undefined;
  readonly allowPrivateMode?: boolean | undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toIso(value: unknown): string | null {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString();
  }
  return null;
}

function namespaceConvId(harness: HarnessId, machine: string, rawId: string): string {
  const cleaned = rawId.trim();
  if (UUID_RE.test(cleaned)) return cleaned;
  const safeMachine = machine.replace(/[^a-zA-Z0-9._-]/g, "_") || "unknown";
  return `${harness}:${safeMachine}:${cleaned}`.slice(0, 180);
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

function finishConversation(opts: {
  readonly harness: HarnessId;
  readonly rawConvId: string;
  readonly machine: string;
  readonly cwd?: string | undefined;
  readonly projectOverride?: string | undefined;
  readonly events: readonly RawImportEvent[];
  readonly allowPrivateMode: boolean;
  readonly sinceIso?: string | undefined;
}): ImportedConversation | null {
  const convId = namespaceConvId(opts.harness, opts.machine, opts.rawConvId);
  const project = opts.projectOverride ?? deriveProject(opts.cwd) ?? undefined;

  const tracker = createPrivateTracker({ allowPrivateMode: opts.allowPrivateMode });
  let maxTs = "";
  for (const ev of opts.events) {
    if (ev.kind === "turn" && ev.turn) {
      if (ev.turn.ts > maxTs) maxTs = ev.turn.ts;
      tracker.observeTurn(ev.turn);
    } else if (ev.kind === "usage" && ev.usage) {
      if (ev.usage.ts && ev.usage.ts > maxTs) maxTs = ev.usage.ts;
      tracker.observeUsage({ ...ev.usage, provider: ev.usage.provider ?? undefined });
    }
  }
  const { publicTurns, publicUsage, privateUsage } = tracker.result();

  if (publicTurns.length === 0 && publicUsage.length === 0 && privateUsage.length === 0) {
    return null;
  }
  const endedAt = maxTs || new Date().toISOString();
  if (opts.sinceIso && endedAt < opts.sinceIso) return null;

  return {
    harness: opts.harness,
    convId,
    machine: opts.machine,
    ...(project ? { project } : {}),
    endedAt,
    publicTurns,
    publicUsage,
    privateUsage,
  };
}

// ── 1. Claude Code: ~/.claude/projects/<folder>/<session_id>.jsonl ────────────

function readHookSnapshot(
  file: string,
  harness: "claude" | "antigravity",
  id: string,
  env: NodeJS.ProcessEnv,
) {
  const before = fs.statSync(file);
  let end = 0;
  let cwd: string | undefined;
  let explicit = false;
  let truncated = false;
  const records: unknown[] = [];
  for (const row of readRecords(file)) {
    const e = row.entry;
    if (!isRecord(e) || typeof e.type !== "string") throw new Error("Invalid record");
    if (typeof e.cwd === "string") {
      if (isProjectIgnored(e.cwd, env)) return null;
      cwd ??= e.cwd;
    }
    if (e.source === "USER_EXPLICIT") explicit = true;
    if (Array.isArray(e.truncated_fields) && e.truncated_fields.includes("content"))
      truncated = true;
    end = row.end;
    records.push(e);
  }
  const after = fs.statSync(file);
  if (
    end !== before.size ||
    end !== after.size ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs
  )
    throw new Error("Incomplete snapshot");
  const decoded =
    harness === "claude"
      ? extractClaudeEvents(records, { sessionId: id })
      : extractAntigravityEvents(records, { conversationId: id });
  const events: RawImportEvent[] = decoded.events.map((ev) =>
    ev.kind === "usage"
      ? ev
      : { kind: "turn", turn: { ...ev.turn, ts: ev.turn.ts ?? before.mtime.toISOString() } },
  );
  return {
    events,
    cwd,
    explicit,
    authoritative:
      !truncated &&
      Date.now() - before.mtimeMs > 300000 &&
      (harness === "claude" || file.endsWith("transcript_full.jsonl")),
  };
}

function readClaudeHistory(opts: ReadHarnessOptions = {}): HarnessReadResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  const root = path.join(home, ".claude", "projects");
  if (!fs.existsSync(root)) {
    return { harness: "claude", conversations: [], skippedIgnored: 0, problems: [], source: null };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  for (const dirent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const dir = path.join(root, dirent.name);
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      try {
        const rawConvId = name.slice(0, -".jsonl".length);
        const source = readHookSnapshot(file, "claude", rawConvId, env);
        if (!source) {
          skippedIgnored++;
          continue;
        }
        const { events, cwd } = source;
        const conv = finishConversation({
          harness: "claude",
          rawConvId,
          machine,
          cwd,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push({ ...conv, authoritative: source.authoritative });
      } catch (err) {
        problems.push(`${file}: ${(err as Error).message}`);
      }
    }
  }

  return { harness: "claude", conversations, skippedIgnored, problems, source: root };
}

// ── 2. Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl ────────────────────

function readCodexHistory(opts: ReadHarnessOptions = {}): HarnessReadResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  const root = path.join(home, ".codex", "sessions");
  if (!fs.existsSync(root)) {
    return { harness: "codex", conversations: [], skippedIgnored: 0, problems: [], source: null };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  for (const file of listFiles(root, (n) => n.startsWith("rollout-") && n.endsWith(".jsonl"))) {
    try {
      const before = fs.statSync(file);
      let convId: string | undefined;
      let cwd: string | undefined;
      let end = 0;
      let complete = false;
      let skip = false;
      const events: RawImportEvent[] = [];
      const state = {};
      for (const row of readRecords(file)) {
        const e = row.entry;
        if (!isRecord(e) || typeof e.type !== "string") throw new Error("Invalid Codex record");
        end = row.end;
        const p = isRecord(e.payload) ? e.payload : {};
        if (e.type === "session_meta" || e.type === "turn_context") {
          if (e.type === "session_meta") {
            if (isRecord(p.source) && "subagent" in p.source) {
              skip = true;
              break;
            }
            if (typeof p.id === "string") convId ??= p.id.trim();
          }
          if (typeof p.cwd === "string") {
            cwd ??= p.cwd;
            if (isProjectIgnored(p.cwd, env)) {
              skippedIgnored++;
              skip = true;
              break;
            }
          }
        }
        if (!convId) throw new Error("Missing Codex identity");
        if (e.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted"))
          complete = true;
        else if (
          (e.type === "event_msg" && p.type === "task_started") ||
          e.type === "turn_context" ||
          e.type === "response_item"
        )
          complete = false;
        for (const ev of decodeCodexRecord(e, end, codexSessionId(convId, machine), state)) {
          if (ev.kind === "turn") {
            complete = false;
            events.push({
              kind: "turn",
              turn: { ...ev.turn, ts: toIso(ev.turn.ts) ?? before.mtime.toISOString() },
            });
          } else events.push(ev);
        }
      }
      if (skip || !convId) continue;
      const after = fs.statSync(file);
      if (
        before.size !== end ||
        before.mtimeMs !== after.mtimeMs ||
        after.size !== end ||
        before.ino !== after.ino
      )
        throw new Error("Incomplete Codex snapshot");
      const conv = finishConversation({
        harness: "codex",
        rawConvId: convId,
        machine,
        cwd,
        events,
        allowPrivateMode: allowPrivate,
        sinceIso: opts.since,
      });
      if (conv) conversations.push({ ...conv, authoritative: complete });
    } catch {
      problems.push("Codex rollout incomplete, malformed or unreadable");
    }
  }
  return { harness: "codex", conversations, skippedIgnored, problems, source: root };
}

// ── 3. Pi: ~/.pi/agent/sessions/<folder>/<ts>_<id>.jsonl ──────────────────────

function readPiHistory(opts: ReadHarnessOptions = {}): HarnessReadResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  const root = path.join(home, ".pi", "agent", "sessions");
  if (!fs.existsSync(root)) {
    return { harness: "pi", conversations: [], skippedIgnored: 0, problems: [], source: null };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  for (const file of listFiles(root, (n) => n.endsWith(".jsonl"))) {
    try {
      const before = fs.statSync(file);
      let end = 0;
      let convId: string | undefined;
      let cwd: string | undefined;
      let ignored = false;
      const messages: unknown[] = [];
      for (const row of readRecords(file)) {
        const e = row.entry;
        end = row.end;
        if (!isRecord(e) || typeof e.type !== "string") throw new Error("Invalid Pi row");
        if (e.type === "session") {
          if (convId || typeof e.id !== "string" || !e.id) throw new Error("Invalid Pi header");
          convId = e.id;
          cwd = typeof e.cwd === "string" ? e.cwd : undefined;
          if (isProjectIgnored(cwd, env)) {
            ignored = true;
            break;
          }
        } else if (e.type === "message" || e.type === "compaction") {
          if (!convId) throw new Error("Missing Pi header");
          const timestamp = Date.parse(toIso(e.timestamp) ?? "");
          if (e.type === "compaction") messages.push({ role: "compaction", timestamp });
          else {
            if (!isRecord(e.message) || typeof e.message.role !== "string")
              throw new Error("Invalid Pi message");
            messages.push({
              ...e.message,
              timestamp:
                e.message.timestamp ?? (Number.isFinite(timestamp) ? timestamp : undefined),
            });
          }
        }
      }
      if (ignored) {
        skippedIgnored++;
        continue;
      }
      const after = fs.statSync(file);
      if (
        !convId ||
        end !== before.size ||
        end !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ino !== after.ino
      )
        throw new Error("Incomplete Pi snapshot");
      const decoded = decodePiMessages(messages, { convId, deltaSeq: 1 });
      const events = decoded.events.map(importCaptureEvent);
      const conv = finishConversation({
        harness: "pi",
        rawConvId: convId,
        machine,
        cwd,
        events,
        allowPrivateMode: allowPrivate,
        sinceIso: opts.since,
      });
      if (conv)
        conversations.push({
          ...conv,
          convId,
          authoritative: decoded.complete && Date.now() - before.mtimeMs > 300000,
        });
    } catch {
      problems.push("Pi session incomplete, malformed or unreadable");
    }
  }
  return { harness: "pi", conversations, skippedIgnored, problems, source: root };
}

function importCaptureEvent(event: CaptureEvent): RawImportEvent {
  if (event.kind === "usage") return event;
  const { role, text, ts, tool_name, tool_ok } = event.turn;
  return {
    kind: "turn",
    turn: {
      role,
      text,
      ts: ts ?? "",
      tool_name,
      tool_ok: tool_ok == null ? undefined : tool_ok ? 1 : 0,
    },
  };
}

// ── 4. OpenCode: ~/.local/share/opencode/opencode.db ──────────────────────────

async function openReadOnlySqlite(filePath: string): Promise<{
  prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[] };
  close: () => void;
}> {
  const mod = (await import("node:sqlite")) as unknown as {
    DatabaseSync: new (
      filename: string,
      options?: { readOnly?: boolean },
    ) => {
      prepare: (sql: string) => { all: (...params: unknown[]) => Record<string, unknown>[] };
      close: () => void;
    };
  };
  return new mod.DatabaseSync(filePath, { readOnly: true });
}

async function readOpenCodeHistory(opts: ReadHarnessOptions = {}): Promise<HarnessReadResult> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  const xdgData = env.XDG_DATA_HOME?.trim() || path.join(home, ".local", "share");
  const file = path.join(xdgData, "opencode", "opencode.db");
  if (!fs.existsSync(file)) {
    return {
      harness: "opencode",
      conversations: [],
      skippedIgnored: 0,
      problems: [],
      source: null,
    };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  let db: Awaited<ReturnType<typeof openReadOnlySqlite>>;
  try {
    db = await openReadOnlySqlite(file);
  } catch (err) {
    return {
      harness: "opencode",
      conversations,
      skippedIgnored,
      problems: [`${file}: ${(err as Error).message}`],
      source: file,
    };
  }

  try {
    db.prepare("BEGIN").all();
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => r.name),
    );
    const modern = tables.has("session_v2");
    const names = modern
      ? ["session_v2", "session_message", "session_part"]
      : ["session", "message", "part"];
    if (!names.every((name) => tables.has(name))) throw new Error("Unknown OpenCode format");
    const sessions = db
      .prepare(
        modern
          ? "SELECT id,directory FROM session_v2 WHERE parent_id IS NULL"
          : "SELECT id,directory FROM session WHERE parent_id IS NULL",
      )
      .all();
    const msgStmt = db.prepare(
      modern
        ? "SELECT id,type,time_created,data FROM session_message WHERE session_id=? ORDER BY seq,id"
        : "SELECT id,time_created,data FROM message WHERE session_id=? ORDER BY time_created,id",
    );
    const partStmt = db.prepare(
      modern
        ? "SELECT message_id,type,data FROM session_part WHERE session_id=? ORDER BY ordinal"
        : "SELECT message_id,data FROM part WHERE session_id=? ORDER BY time_created,id",
    );
    for (const s of sessions) {
      const id = String(s.id);
      const cwd = typeof s.directory === "string" ? s.directory : undefined;
      if (isProjectIgnored(cwd, env)) {
        skippedIgnored++;
        continue;
      }
      try {
        const partsByMsg = new Map<string, Record<string, unknown>[]>();
        for (const p of partStmt.all(id)) {
          const part: unknown = JSON.parse(String(p.data));
          if (!isRecord(part)) throw new Error("Invalid part");
          const key = String(p.message_id);
          const list = partsByMsg.get(key) ?? [];
          list.push(modern ? { ...part, type: p.type } : part);
          partsByMsg.set(key, list);
        }
        const events: RawImportEvent[] = [];
        const rows = msgStmt.all(id);
        let complete = true;
        for (const m of rows) {
          const data: unknown = JSON.parse(String(m.data));
          if (!isRecord(data)) throw new Error("Invalid message");
          const role = modern ? m.type : data.role;
          const key = String(m.id);
          const parts = partsByMsg.get(key) ?? [];
          partsByMsg.delete(key);
          const time = isRecord(data.time) ? data.time : {};
          const created = time.created ?? m.time_created;
          if (role === "shell") {
            const crumb = formatToolBreadcrumb({
              toolName: "shell",
              ok: data.exit === 0,
              exitCode: typeof data.exit === "number" ? data.exit : undefined,
            });
            events.push({
              kind: "turn",
              turn: {
                role: "tool",
                ts: toIso(created) ?? "",
                text: crumb.text,
                tool_name: crumb.toolName,
                tool_ok: crumb.toolOk,
              },
            });
            continue;
          }
          if (role !== "user" && role !== "assistant") {
            if (role !== "idle" && role !== "synthetic") complete = false;
            continue;
          }
          if (
            parts.some(
              (p) =>
                p.type === "tool" &&
                isRecord(p.state) &&
                ["pending", "running"].includes(String(p.state.status)),
            )
          )
            throw new Error("Pending tool");
          const model = isRecord(data.model) ? data.model : {};
          const info = {
            ...data,
            role,
            id: key,
            time: { ...time, created },
            providerID: data.providerID ?? model.providerID,
            modelID: data.modelID ?? model.id,
          };
          if (modern && role === "user") {
            if (typeof data.text !== "string") throw new Error("Missing user text");
            if (data.text)
              events.push({
                kind: "turn",
                turn: { role: "user", text: data.text, ts: toIso(created) ?? "" },
              });
          } else {
            if (
              modern &&
              Array.isArray(data.content) &&
              data.content.length > 0 &&
              parts.length === 0
            )
              throw new Error("Missing parts");
            events.push(...decodeOpenCodeMessage(info, parts, id, key).map(importCaptureEvent));
          }
        }
        if (partsByMsg.size) throw new Error("Orphan parts");
        const conv = finishConversation({
          harness: "opencode",
          rawConvId: id,
          machine,
          cwd,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv)
          conversations.push({
            ...conv,
            convId: id,
            authoritative: complete && modern && rows.at(-1)?.type === "idle",
          });
      } catch {
        problems.push("OpenCode session incomplete, malformed or unreadable");
      }
    }
  } catch {
    problems.push("Unsupported or unreadable OpenCode database");
  } finally {
    db.close();
  }
  return { harness: "opencode", conversations, skippedIgnored, problems, source: file };
}

// ── 5. Hermes: $HERMES_HOME/state.db ──────────────────────────────────────────

async function readHermesHistory(opts: ReadHarnessOptions = {}): Promise<HarnessReadResult> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  const hermesHome = env.HERMES_HOME?.trim() || path.join(home, ".hermes");
  const file = path.join(hermesHome, "state.db");
  if (!fs.existsSync(file)) {
    return { harness: "hermes", conversations: [], skippedIgnored: 0, problems: [], source: null };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  let db: Awaited<ReturnType<typeof openReadOnlySqlite>>;
  try {
    db = await openReadOnlySqlite(file);
  } catch (err) {
    return {
      harness: "hermes",
      conversations,
      skippedIgnored,
      problems: [`${file}: ${(err as Error).message}`],
      source: file,
    };
  }

  try {
    const sessCols = new Set(
      db
        .prepare("PRAGMA table_info(sessions)")
        .all()
        .map((r) => String(r.name)),
    );
    const msgCols = new Set(
      db
        .prepare("PRAGMA table_info(messages)")
        .all()
        .map((r) => String(r.name)),
    );
    if (!sessCols.has("id") || !msgCols.has("content") || !msgCols.has("timestamp")) {
      return {
        harness: "hermes",
        conversations,
        skippedIgnored,
        problems: [`${file}: unsupported Hermes database layout`],
        source: file,
      };
    }

    const repoCol = sessCols.has("git_repo_root") ? "git_repo_root" : "NULL AS git_repo_root";
    const sessions = db.prepare(`SELECT id, ${repoCol} FROM sessions`).all();
    const compCol = msgCols.has("_compressed_summary")
      ? "_compressed_summary"
      : "0 AS _compressed_summary";
    const messages = db.prepare(
      `SELECT role, content, timestamp, ${compCol} FROM messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY timestamp, id`,
    );

    for (const s of sessions) {
      const id = String(s.id);
      const repoRoot =
        typeof s.git_repo_root === "string" && s.git_repo_root ? s.git_repo_root : undefined;
      if (repoRoot && isProjectIgnored(repoRoot, env)) {
        skippedIgnored += 1;
        continue;
      }
      try {
        const events: RawImportEvent[] = [];
        for (const m of messages.all(id)) {
          const ts = toIso(m.timestamp) ?? new Date().toISOString();
          const text = typeof m.content === "string" ? m.content.trim() : "";
          if (!text) continue;
          if (m._compressed_summary) {
            events.push({ kind: "turn", turn: { role: "compaction", text, ts } });
          } else if (m.role === "user" || m.role === "assistant") {
            events.push({ kind: "turn", turn: { role: m.role, text, ts } });
          }
        }
        const conv = finishConversation({
          harness: "hermes",
          rawConvId: id,
          machine,
          projectOverride: repoRoot ? path.basename(repoRoot) : undefined,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push(conv);
      } catch (err) {
        problems.push(`Hermes session ${id}: ${(err as Error).message}`);
      }
    }
  } finally {
    db.close();
  }

  return { harness: "hermes", conversations, skippedIgnored, problems, source: file };
}

// ── 6. Antigravity: ~/.gemini/{antigravity-cli,antigravity,antigravity-ide}/brain/<id> ──

const ANTIGRAVITY_PRODUCTS = ["antigravity-cli", "antigravity", "antigravity-ide"] as const;

function readAntigravityHistory(opts: ReadHarnessOptions = {}): HarnessReadResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;

  const brains = ANTIGRAVITY_PRODUCTS.map((p) => path.join(home, ".gemini", p, "brain")).filter(
    (d) => fs.existsSync(d),
  );
  if (brains.length === 0) {
    return {
      harness: "antigravity",
      conversations: [],
      skippedIgnored: 0,
      problems: [],
      source: null,
    };
  }

  const globalIgnored = isProjectIgnored(null, env);
  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  for (const brain of brains) {
    for (const dirent of fs.readdirSync(brain, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const logDir = path.join(brain, dirent.name, ".system_generated", "logs");
      const fullFile = path.join(logDir, "transcript_full.jsonl");
      const compactFile = path.join(logDir, "transcript.jsonl");
      const file = fs.existsSync(fullFile)
        ? fullFile
        : fs.existsSync(compactFile)
          ? compactFile
          : null;
      if (!file) continue;
      if (globalIgnored) {
        skippedIgnored += 1;
        continue;
      }

      try {
        const source = readHookSnapshot(file, "antigravity", dirent.name, env);
        if (!source) {
          skippedIgnored++;
          continue;
        }
        const { events, cwd } = source;
        if (!source.explicit) continue;
        const conv = finishConversation({
          harness: "antigravity",
          rawConvId: dirent.name,
          cwd,
          machine,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push({ ...conv, authoritative: source.authoritative });
      } catch (err) {
        problems.push(`${file}: ${(err as Error).message}`);
      }
    }
  }

  return {
    harness: "antigravity",
    conversations,
    skippedIgnored,
    problems,
    source: brains[0] ?? null,
  };
}

// ── 7 & 8. Cordis (Aeven & DeepSeek Harness): $AVN_HOME / $DSH_HOME sessions ──

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;

// Stop decompression before unbounded input can accumulate. Never publish a prefix
// when a bad record, partial write or decompressor error could hide a privacy control.
async function* cordisRows(file: string): AsyncGenerator<Record<string, unknown>> {
  const stream = fs.createReadStream(file);
  const transform = file.endsWith(".gz")
    ? zlib.createGunzip()
    : file.endsWith(".zstd")
      ? zlib.createZstdDecompress()
      : null;
  const source = transform ? stream.pipe(transform) : stream;
  if (transform) stream.on("error", (error) => transform.destroy(error));
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let tail = "";
  try {
    for await (const chunk of source) {
      if (!(chunk instanceof Uint8Array)) throw new Error("Invalid stream");
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) throw new Error("Archive too large");
      const text = decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const record: unknown = JSON.parse(line);
        if (!isRecord(record) || typeof record.type !== "string")
          throw new Error("Invalid Cordis event");
        yield record;
      }
    }
    if ((tail + decoder.decode()).trim()) throw new Error("Incomplete Cordis event");
  } finally {
    stream.destroy();
    transform?.destroy();
  }
}

async function readCordisFamily(
  harness: "aeven" | "deepseek-harness",
  rootDir: string,
  opts: ReadHarnessOptions,
): Promise<HarnessReadResult> {
  const env = opts.env ?? process.env;
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  if (!fs.existsSync(rootDir)) {
    return { harness, conversations: [], skippedIgnored: 0, problems: [], source: null };
  }
  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;
  for (const file of listFiles(rootDir, (n) => /\.jsonl(?:\.gz|\.zstd)?$/.test(n))) {
    try {
      const before = fs.statSync(file);
      const convId = path.basename(file).replace(/\.jsonl(?:\.gz|\.zstd)?$/, "");
      let cwd: string | undefined;
      const decoder = createCordisDecoder(convId);
      const events: RawImportEvent[] = [];
      const fallback = before.mtime.toISOString();
      let ignored = isProjectIgnored(undefined, env);
      if (ignored) {
        skippedIgnored++;
        continue;
      }
      for await (const row of cordisRows(file)) {
        const data = row.data;
        const type = String(row.type);
        if (
          (type === "session/header" || type === "session/meta") &&
          isRecord(data) &&
          typeof data.cwd === "string"
        ) {
          cwd ??= data.cwd;
          if (isProjectIgnored(data.cwd, env)) {
            ignored = true;
            break;
          }
        }
        decoder.push(
          { type, data, ...(typeof row.seq === "number" ? { seq: row.seq } : {}) },
          toIso(row.time ?? row.timestamp) ?? fallback,
        );
      }
      if (ignored) {
        skippedIgnored++;
        continue;
      }
      const after = fs.statSync(file);
      if (
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs
      )
        throw new Error("Unstable archive");
      for (const ev of decoder.finish()) {
        if (ev.kind === "usage") events.push({ kind: "usage", usage: ev.usage });
        else
          events.push({
            kind: "turn",
            turn: {
              role: ev.turn.role,
              text: ev.turn.text,
              tool_name: ev.turn.tool_name,
              tool_ok: ev.turn.tool_ok === 1 ? 1 : ev.turn.tool_ok === 0 ? 0 : undefined,
              ts: ev.turn.ts ?? fallback,
            },
          });
      }
      const conv = finishConversation({
        harness,
        rawConvId: convId,
        machine,
        cwd,
        events,
        allowPrivateMode: allowPrivate,
        sinceIso: opts.since,
      });
      if (conv)
        conversations.push({
          ...conv,
          authoritative: Date.now() - before.mtimeMs > 300000 && /\.(?:gz|zstd)$/.test(file),
        });
    } catch {
      problems.push(harness + " archive unreadable, incomplete, changed or too large");
    }
  }
  return { harness, conversations, skippedIgnored, problems, source: rootDir };
}

export async function readAllHarnesses(
  harnesses: readonly HarnessId[] = ALL_HARNESSES,
  opts: ReadHarnessOptions = {},
): Promise<HarnessReadResult[]> {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const results: HarnessReadResult[] = [];
  for (const h of harnesses) {
    if (h === "claude") results.push(readClaudeHistory(opts));
    else if (h === "codex") results.push(readCodexHistory(opts));
    else if (h === "pi") results.push(readPiHistory(opts));
    else if (h === "opencode") results.push(await readOpenCodeHistory(opts));
    else if (h === "hermes") results.push(await readHermesHistory(opts));
    else if (h === "antigravity") results.push(readAntigravityHistory(opts));
    else if (h === "aeven") {
      const avnHome = env.AVN_HOME?.trim() || path.join(home, ".aeven");
      results.push(await readCordisFamily("aeven", path.join(avnHome, "sessions"), opts));
    } else if (h === "deepseek-harness") {
      const dshHome = env.DSH_HOME?.trim() || path.join(home, ".dsh");
      results.push(
        await readCordisFamily("deepseek-harness", path.join(dshHome, "sessions"), opts),
      );
    }
  }
  return results;
}
