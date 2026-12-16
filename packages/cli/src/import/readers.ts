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

const PRIVATE_ON = "[librarian:private=on]";
const PRIVATE_OFF = "[librarian:private=off]";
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

function nonNegInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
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

function jsonLines(filePath: string): unknown[] {
  const out: unknown[] = [];
  for (const line of fs.readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // Torn trailing line from a live writer — skip cleanly.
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

function textBlocks(content: unknown, blockType = "text"): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === blockType && typeof item.text === "string") {
      const t = item.text.trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n").trim();
}

function extractResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (isRecord(block) && typeof block.text === "string") parts.push(block.text);
    }
    return parts.join("\n");
  }
  if (isRecord(content)) {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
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
        let cwd: string | undefined;
        const events: RawImportEvent[] = [];
        const pendingTools = new Map<string, { name: string; args: unknown }>();
        const seenMsgIds = new Set<string>();
        let usageIdx = 0;

        for (const e of jsonLines(file)) {
          if (!isRecord(e)) continue;
          if (e.isSidechain === true || e.isMeta === true) continue;
          if (typeof e.cwd === "string" && !cwd) cwd = e.cwd;
          const ts = toIso(e.timestamp) ?? new Date().toISOString();

          if (e.isCompactSummary === true || e.type === "summary") {
            const summary =
              typeof e.summary === "string"
                ? e.summary
                : isRecord(e.message)
                  ? textBlocks(e.message.content, "text")
                  : "Context compacted.";
            events.push({
              kind: "turn",
              turn: { role: "compaction", text: summary || "Context compacted.", ts },
            });
            continue;
          }

          if (e.type !== "user" && e.type !== "assistant") continue;
          const msg = e.message;
          if (!isRecord(msg)) continue;

          if (msg.role === "user") {
            if (typeof msg.content === "string" && msg.content.trim()) {
              events.push({ kind: "turn", turn: { role: "user", text: msg.content.trim(), ts } });
            } else if (Array.isArray(msg.content)) {
              // Emit text blocks BEFORE tool_result blocks so any `[librarian:private=on]`
              // in the same message suppresses its tool breadcrumbs too.
              const prose = textBlocks(msg.content, "text");
              if (prose) {
                events.push({ kind: "turn", turn: { role: "user", text: prose, ts } });
              }
              for (const b of msg.content) {
                if (!isRecord(b) || b.type !== "tool_result") continue;
                const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
                const p = id ? pendingTools.get(id) : undefined;
                if (id) pendingTools.delete(id);
                const isErr = b.is_error === true;
                const outText = extractResultText(b.content);
                const bc = formatToolBreadcrumb({
                  toolName: p?.name ?? "tool",
                  args: p?.args,
                  ok: !isErr,
                  ...(isErr ? { error: outText } : { output: outText }),
                });
                events.push({
                  kind: "turn",
                  turn: {
                    role: "tool",
                    text: bc.text,
                    ts,
                    tool_name: bc.toolName,
                    tool_ok: bc.toolOk,
                  },
                });
              }
            }
          } else if (msg.role === "assistant") {
            const prose = textBlocks(msg.content, "text");
            if (prose) events.push({ kind: "turn", turn: { role: "assistant", text: prose, ts } });
            if (Array.isArray(msg.content)) {
              for (const b of msg.content) {
                if (isRecord(b) && b.type === "tool_use" && typeof b.id === "string") {
                  pendingTools.set(b.id, {
                    name: typeof b.name === "string" ? b.name : "tool",
                    args: b.input,
                  });
                }
              }
            }
            // Anthropic usage (dedupe streamed chunks by message.id).
            if (isRecord(msg.usage)) {
              const msgId = typeof msg.id === "string" && msg.id ? msg.id : `idx-${++usageIdx}`;
              if (!seenMsgIds.has(msgId)) {
                seenMsgIds.add(msgId);
                const u = msg.usage;
                const inputUncached = nonNegInt(u.input_tokens);
                const cacheRead = nonNegInt(u.cache_read_input_tokens);
                const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
                const output = nonNegInt(u.output_tokens);
                if (inputUncached + cacheRead + cacheWrite + output > 0) {
                  events.push({
                    kind: "usage",
                    usage: {
                      id: `${rawConvId}:${msgId}`,
                      model: typeof msg.model === "string" ? msg.model : "unknown",
                      provider: "anthropic",
                      ts,
                      input_uncached: inputUncached,
                      cache_read: cacheRead,
                      cache_write: cacheWrite,
                      output,
                      reasoning: 0,
                    },
                  });
                }
              }
            }
          }
        }

        if (isProjectIgnored(cwd, env)) {
          skippedIgnored += 1;
          continue;
        }
        const conv = finishConversation({
          harness: "claude",
          rawConvId,
          machine,
          cwd,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push(conv);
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
      let convId: string | undefined;
      let cwd: string | undefined;
      let usageIdx = 0;
      const pendingTools = new Map<string, { name: string; args: unknown }>();
      const events: RawImportEvent[] = [];

      for (const e of jsonLines(file)) {
        if (!isRecord(e)) continue;
        if (e.type === "session") {
          if (typeof e.id === "string") convId ??= e.id;
          if (typeof e.cwd === "string") cwd ??= e.cwd;
          continue;
        }
        const ts = toIso(e.timestamp) ?? new Date().toISOString();
        if (e.type === "compaction") {
          const summary = typeof e.summary === "string" ? e.summary : "Context compacted.";
          events.push({ kind: "turn", turn: { role: "compaction", text: summary, ts } });
          continue;
        }
        const msg = e.type === "message" && isRecord(e.message) ? e.message : e;
        const msgTs = toIso(msg.timestamp) ?? ts;
        if (msg.role === "user") {
          const text = textBlocks(msg.content, "text");
          if (text) events.push({ kind: "turn", turn: { role: "user", text, ts: msgTs } });
        } else if (msg.role === "assistant") {
          const text = textBlocks(msg.content, "text");
          if (text) events.push({ kind: "turn", turn: { role: "assistant", text, ts: msgTs } });
          if (Array.isArray(msg.content)) {
            for (const b of msg.content) {
              if (isRecord(b) && b.type === "toolCall" && typeof b.id === "string") {
                pendingTools.set(b.id, {
                  name: typeof b.name === "string" ? b.name : "tool",
                  args: b.arguments,
                });
              }
            }
          }
          if (isRecord(msg.usage)) {
            const u = msg.usage;
            const inputUncached = nonNegInt(u.input);
            const cacheRead = nonNegInt(u.cacheRead);
            const cacheWrite = nonNegInt(u.cacheWrite);
            const output = nonNegInt(u.output);
            if (inputUncached + cacheRead + cacheWrite + output > 0) {
              usageIdx += 1;
              const provider = typeof msg.provider === "string" ? msg.provider : undefined;
              const rawModel = typeof msg.model === "string" ? msg.model : "unknown";
              const model =
                provider && !rawModel.includes("/") ? `${provider}/${rawModel}` : rawModel;
              const costObj = isRecord(u.cost) ? u.cost : null;
              const costUsd =
                costObj && typeof costObj.total === "number" && Number.isFinite(costObj.total)
                  ? costObj.total
                  : undefined;
              events.push({
                kind: "usage",
                usage: {
                  id: `${convId ?? path.basename(file)}:${typeof msg.id === "string" ? msg.id : `u-${usageIdx}`}`,
                  model,
                  ...(provider ? { provider } : {}),
                  ts: msgTs,
                  input_uncached: inputUncached,
                  cache_read: cacheRead,
                  cache_write: cacheWrite,
                  output,
                  reasoning: 0,
                  ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
                },
              });
            }
          }
        } else if (msg.role === "toolResult") {
          const id = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
          const call = id ? pendingTools.get(id) : undefined;
          if (id) pendingTools.delete(id);
          const isErr = msg.isError === true;
          const outText = extractResultText(msg.content);
          const bc = formatToolBreadcrumb({
            toolName: call?.name ?? (typeof msg.toolName === "string" ? msg.toolName : "tool"),
            args: call?.args,
            ok: !isErr,
            ...(isErr ? { error: outText } : { output: outText }),
          });
          events.push({
            kind: "turn",
            turn: {
              role: "tool",
              text: bc.text,
              ts: msgTs,
              tool_name: bc.toolName,
              tool_ok: bc.toolOk,
            },
          });
        }
      }

      const rawId = convId ?? path.basename(file, ".jsonl");
      if (cwd && isProjectIgnored(cwd, env)) {
        skippedIgnored += 1;
        continue;
      }
      const conv = finishConversation({
        harness: "pi",
        rawConvId: rawId,
        machine,
        cwd,
        events,
        allowPrivateMode: allowPrivate,
        sinceIso: opts.since,
      });
      if (conv) conversations.push(conv);
    } catch (err) {
      problems.push(`${file}: ${(err as Error).message}`);
    }
  }

  return { harness: "pi", conversations, skippedIgnored, problems, source: root };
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
    const sessions = db.prepare("SELECT id, directory FROM session WHERE parent_id IS NULL").all();
    const msgStmt = db.prepare(
      "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id",
    );
    const partStmt = db.prepare(
      "SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created, id",
    );

    for (const s of sessions) {
      const id = String(s.id);
      const cwd = typeof s.directory === "string" ? s.directory : undefined;
      if (cwd && isProjectIgnored(cwd, env)) {
        skippedIgnored += 1;
        continue;
      }
      try {
        const partsByMsg = new Map<string, Record<string, unknown>[]>();
        for (const p of partStmt.all(id)) {
          const parsed = JSON.parse(String(p.data)) as unknown;
          if (!isRecord(parsed)) continue;
          const mId = String(p.message_id);
          const list = partsByMsg.get(mId) ?? [];
          list.push(parsed);
          partsByMsg.set(mId, list);
        }

        const events: RawImportEvent[] = [];
        for (const m of msgStmt.all(id)) {
          const info = JSON.parse(String(m.data)) as unknown;
          if (!isRecord(info)) continue;
          const ts =
            toIso(isRecord(info.time) ? info.time.created : m.time_created) ??
            new Date().toISOString();
          if (info.summary === true) {
            events.push({
              kind: "turn",
              turn: { role: "compaction", text: "Context compacted.", ts },
            });
            continue;
          }
          if (info.role !== "user" && info.role !== "assistant") continue;
          const parts = partsByMsg.get(String(m.id)) ?? [];
          const textParts = parts
            .filter(
              (part) => part.type === "text" && typeof part.text === "string" && part.text.trim(),
            )
            .map((part) => String(part.text).trim());
          // Emit message prose BEFORE tool parts so any `[librarian:private=on]` marker
          // in the same message suppresses its tool breadcrumbs too.
          if (textParts.length > 0) {
            events.push({
              kind: "turn",
              turn: { role: info.role, text: textParts.join("\n"), ts },
            });
          }
          for (const part of parts) {
            if (part.type !== "tool") continue;
            const state = isRecord(part.state) ? part.state : {};
            const status = typeof state.status === "string" ? state.status : "completed";
            const isErr = status === "error";
            const bc = formatToolBreadcrumb({
              toolName: typeof part.tool === "string" ? part.tool : "tool",
              args: state.input,
              ok: !isErr,
              ...(isErr
                ? { error: extractResultText(state.error ?? state.output) }
                : { output: extractResultText(state.output) }),
            });
            events.push({
              kind: "turn",
              turn: {
                role: "tool",
                text: bc.text,
                ts,
                tool_name: bc.toolName,
                tool_ok: bc.toolOk,
              },
            });
          }
          if (info.role === "assistant" && isRecord(info.tokens)) {
            const tok = info.tokens;
            const cache = isRecord(tok.cache) ? tok.cache : {};
            const inputUncached = nonNegInt(tok.input);
            const cacheRead = nonNegInt(cache.read);
            const cacheWrite = nonNegInt(cache.write);
            const output = nonNegInt(tok.output);
            const reasoning = nonNegInt(tok.reasoning);
            if (inputUncached + cacheRead + cacheWrite + output + reasoning > 0) {
              const provider = typeof info.providerID === "string" ? info.providerID : undefined;
              const rawModel = typeof info.modelID === "string" ? info.modelID : "unknown";
              const model =
                provider && !rawModel.includes("/") ? `${provider}/${rawModel}` : rawModel;
              events.push({
                kind: "usage",
                usage: {
                  id: `${id}:${String(m.id)}`,
                  model,
                  ...(provider ? { provider } : {}),
                  ts,
                  input_uncached: inputUncached,
                  cache_read: cacheRead,
                  cache_write: cacheWrite,
                  output,
                  reasoning,
                  ...(typeof info.cost === "number" && Number.isFinite(info.cost)
                    ? { cost_usd: info.cost }
                    : {}),
                },
              });
            }
          }
        }

        const conv = finishConversation({
          harness: "opencode",
          rawConvId: id,
          machine,
          cwd,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push(conv);
      } catch (err) {
        problems.push(`OpenCode session ${id}: ${(err as Error).message}`);
      }
    }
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

function unwrapAntigravityUserText(raw: string): string {
  const trimmed = raw.trim();
  const match = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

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
        const events: RawImportEvent[] = [];
        const pendingTools = new Map<string, { name: string; args: unknown }>();
        let hasUserExplicit = false;
        let usageIdx = 0;

        for (const e of jsonLines(file)) {
          if (!isRecord(e)) continue;
          const ts = toIso(e.created_at ?? e.timestamp) ?? new Date().toISOString();
          const truncated =
            Array.isArray(e.truncated_fields) && e.truncated_fields.includes("content");

          if (e.type === "CONTEXT_SUMMARY" || e.type === "COMPACTION") {
            const summary =
              typeof e.content === "string" && e.content.trim()
                ? e.content.trim()
                : "Context compacted.";
            events.push({ kind: "turn", turn: { role: "compaction", text: summary, ts } });
            continue;
          }

          if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
            hasUserExplicit = true;
            const raw = typeof e.content === "string" ? unwrapAntigravityUserText(e.content) : "";
            if (raw || truncated) {
              events.push({ kind: "turn", turn: { role: "user", text: raw, ts, truncated } });
            }
          } else if (e.type === "PLANNER_RESPONSE") {
            const raw = typeof e.content === "string" ? e.content.trim() : "";
            if (raw || truncated) {
              events.push({ kind: "turn", turn: { role: "assistant", text: raw, ts, truncated } });
            }
            if (Array.isArray(e.tool_calls)) {
              for (const tc of e.tool_calls) {
                if (!isRecord(tc)) continue;
                const tcId = typeof tc.id === "string" ? tc.id : "";
                const tcName = typeof tc.name === "string" ? tc.name : "tool";
                if (tcId) pendingTools.set(tcId, { name: tcName, args: tc.args ?? tc.arguments });
              }
            }
            const rawUsage = isRecord(e.usage)
              ? e.usage
              : isRecord(e.token_usage)
                ? e.token_usage
                : null;
            if (rawUsage) {
              const cacheRead = nonNegInt(
                rawUsage.cached_content_token_count ??
                  rawUsage.cache_read ??
                  rawUsage.cached_tokens,
              );
              const promptTotal = nonNegInt(
                rawUsage.prompt_token_count ?? rawUsage.prompt_tokens ?? rawUsage.input_tokens,
              );
              const inputUncached =
                typeof rawUsage.input_uncached === "number"
                  ? nonNegInt(rawUsage.input_uncached)
                  : Math.max(0, promptTotal - cacheRead);
              const output = nonNegInt(
                rawUsage.candidates_token_count ??
                  rawUsage.output_tokens ??
                  rawUsage.completion_tokens,
              );
              const reasoning = nonNegInt(
                rawUsage.thoughts_token_count ?? rawUsage.reasoning_tokens ?? rawUsage.reasoning,
              );
              if (inputUncached + cacheRead + output + reasoning > 0) {
                usageIdx += 1;
                events.push({
                  kind: "usage",
                  usage: {
                    id: `${dirent.name}:ag-${usageIdx}`,
                    model: typeof e.model === "string" ? e.model : "gemini",
                    provider: "google",
                    ts,
                    input_uncached: inputUncached,
                    cache_read: cacheRead,
                    cache_write: 0,
                    output,
                    reasoning,
                  },
                });
              }
            }
          } else if (e.type === "TOOL_RESULT") {
            const tcId = typeof e.tool_call_id === "string" ? e.tool_call_id : "";
            const call = tcId ? pendingTools.get(tcId) : undefined;
            if (tcId) pendingTools.delete(tcId);
            const isErr = Boolean(e.is_error ?? e.error);
            const outText = extractResultText(e.error ?? e.content ?? e.output);
            const bc = formatToolBreadcrumb({
              toolName: call?.name ?? (typeof e.tool_name === "string" ? e.tool_name : "tool"),
              args: call?.args,
              ok: !isErr,
              ...(isErr ? { error: outText } : { output: outText }),
            });
            events.push({
              kind: "turn",
              turn: {
                role: "tool",
                text: bc.text,
                ts,
                tool_name: bc.toolName,
                tool_ok: bc.toolOk,
              },
            });
          }
        }
        if (!hasUserExplicit) continue;
        const conv = finishConversation({
          harness: "antigravity",
          rawConvId: dirent.name,
          machine,
          events,
          allowPrivateMode: allowPrivate,
          sinceIso: opts.since,
        });
        if (conv) conversations.push(conv);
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

const MAX_GUNZIP_BYTES = 64 * 1024 * 1024;

function extractCordisUsage(raw: unknown, id: string, ts: string): UsageEventInput | null {
  if (!isRecord(raw)) return null;
  const u = isRecord(raw.usage) ? raw.usage : raw;
  const promptDetails = isRecord(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const completionDetails = isRecord(u.completion_tokens_details)
    ? u.completion_tokens_details
    : {};
  const cacheRead = nonNegInt(
    u.cache_read ??
      u.cache_read_input_tokens ??
      u.cached_tokens ??
      promptDetails.cached_tokens ??
      u.prompt_cache_hit_tokens,
  );
  const cacheWrite = nonNegInt(u.cache_write ?? u.cache_creation_input_tokens);
  const inputUncached =
    typeof u.input_uncached === "number"
      ? nonNegInt(u.input_uncached)
      : typeof u.prompt_cache_miss_tokens === "number"
        ? nonNegInt(u.prompt_cache_miss_tokens)
        : typeof u.prompt_tokens === "number"
          ? Math.max(0, nonNegInt(u.prompt_tokens) - cacheRead)
          : nonNegInt(u.input_tokens ?? u.input);
  const output = nonNegInt(u.output ?? u.output_tokens ?? u.completion_tokens);
  const reasoning = nonNegInt(
    u.reasoning ?? u.reasoning_tokens ?? completionDetails.reasoning_tokens,
  );
  if (inputUncached + cacheRead + cacheWrite + output + reasoning === 0) return null;
  const model =
    typeof raw.model === "string" && raw.model.trim()
      ? raw.model.trim()
      : typeof u.model === "string" && u.model.trim()
        ? u.model.trim()
        : "unknown";
  const provider =
    typeof raw.provider === "string" && raw.provider.trim()
      ? raw.provider.trim()
      : typeof u.provider === "string" && u.provider.trim()
        ? u.provider.trim()
        : undefined;
  return {
    id,
    model,
    ...(provider ? { provider } : {}),
    ts,
    input_uncached: inputUncached,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
    reasoning,
  };
}

function readCordisFamily(
  harness: "aeven" | "deepseek-harness",
  rootDir: string,
  opts: ReadHarnessOptions,
): HarnessReadResult {
  const env = opts.env ?? process.env;
  const machine = opts.machine ?? resolveMachine();
  const allowPrivate = opts.allowPrivateMode !== false;
  if (!fs.existsSync(rootDir)) {
    return { harness, conversations: [], skippedIgnored: 0, problems: [], source: null };
  }

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];
  let skippedIgnored = 0;

  for (const file of listFiles(rootDir, (n) => n.endsWith(".jsonl") || n.endsWith(".jsonl.gz"))) {
    try {
      const rawText = file.endsWith(".gz")
        ? zlib
            .gunzipSync(fs.readFileSync(file), { maxOutputLength: MAX_GUNZIP_BYTES })
            .toString("utf8")
        : fs.readFileSync(file, "utf8");
      const convId = path.basename(file).replace(/\.jsonl(?:\.gz)?$/, "");
      let cwd: string | undefined;
      let usageIdx = 0;
      const sequenced: Array<{ seq: number; ev: RawImportEvent }> = [];
      const pendingTools = new Map<string, { seq: number; name: string; args: unknown }>();

      const pushToolResult = (seq: number, raw: Record<string, unknown>, ts: string): void => {
        const id =
          typeof raw.tool_use_id === "string"
            ? raw.tool_use_id
            : typeof raw.tool_call_id === "string"
              ? raw.tool_call_id
              : typeof raw.id === "string"
                ? raw.id
                : "";
        const pending = id ? pendingTools.get(id) : undefined;
        if (id) pendingTools.delete(id);
        const isErr = Boolean(raw.is_error ?? raw.isError ?? raw.error);
        const outText = extractResultText(raw.error ?? raw.content ?? raw.output);
        const bc = formatToolBreadcrumb({
          toolName: pending?.name ?? (typeof raw.name === "string" ? raw.name : "tool"),
          args: pending?.args,
          ok: !isErr,
          ...(isErr ? { error: outText } : { output: outText }),
        });
        sequenced.push({
          seq,
          ev: {
            kind: "turn",
            turn: {
              role: "tool",
              text: bc.text,
              ts,
              tool_name: bc.toolName,
              tool_ok: bc.toolOk,
            },
          },
        });
      };

      const scanContentTools = (seq: number, content: unknown, ts: string): void => {
        if (!Array.isArray(content)) return;
        for (const b of content) {
          if (!isRecord(b)) continue;
          if (b.type === "tool_use" || b.type === "tool_call" || b.type === "toolCall") {
            const id =
              typeof b.id === "string" ? b.id : typeof b.call_id === "string" ? b.call_id : "";
            const name = typeof b.name === "string" ? b.name : "tool";
            if (id) pendingTools.set(id, { seq, name, args: b.input ?? b.arguments });
          } else if (b.type === "tool_result" || b.type === "toolResult") {
            pushToolResult(seq, b, ts);
          }
        }
      };

      let lineIdx = 0;
      for (const line of rawText.split("\n")) {
        if (!line.trim()) continue;
        lineIdx += 1;
        let e: unknown;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(e)) continue;
        const evSeq = typeof e.seq === "number" ? e.seq : lineIdx;
        const ts = toIso(e.time ?? e.timestamp) ?? new Date().toISOString();
        const data = isRecord(e.data) ? e.data : {};

        if (e.type === "session/header" || e.type === "session/meta") {
          if (typeof data.cwd === "string") cwd ??= data.cwd;
        } else if (e.type === "session/rewind") {
          const rewindSeq = typeof data.seq === "number" ? data.seq : -1;
          if (rewindSeq >= 0) {
            for (let i = sequenced.length - 1; i >= 0; i--) {
              if (sequenced[i]!.seq >= rewindSeq) sequenced.splice(i, 1);
            }
            for (const [id, p] of pendingTools.entries()) {
              if (p.seq >= rewindSeq) pendingTools.delete(id);
            }
          }
        } else if (e.type === "user/message") {
          const text = textBlocks(data.content, "text");
          const sourceKind = isRecord(data.source) ? data.source.kind : undefined;
          if (sourceKind !== undefined && sourceKind !== "user") {
            if (text && (text.includes(PRIVATE_ON) || text.includes(PRIVATE_OFF))) {
              sequenced.push({
                seq: evSeq,
                ev: { kind: "turn", turn: { role: "user", text, ts } },
              });
            }
          } else if (text) {
            sequenced.push({
              seq: evSeq,
              ev: { kind: "turn", turn: { role: "user", text, ts } },
            });
          }
          scanContentTools(evSeq, data.content, ts);
        } else if (e.type === "assistant/message") {
          const msg = isRecord(data.message) ? data.message : data;
          const text = textBlocks(msg.content, "text");
          if (text) {
            sequenced.push({
              seq: evSeq,
              ev: { kind: "turn", turn: { role: "assistant", text, ts } },
            });
          }
          scanContentTools(evSeq, msg.content, ts);
          const u =
            extractCordisUsage(msg, `${convId}:${evSeq}:${++usageIdx}`, ts) ??
            extractCordisUsage(data, `${convId}:${evSeq}:${usageIdx}`, ts);
          if (u) sequenced.push({ seq: evSeq, ev: { kind: "usage", usage: u } });
        } else if (e.type === "tool/result") {
          pushToolResult(evSeq, data, ts);
        } else if (e.type === "turn/end") {
          const u = extractCordisUsage(data, `${convId}:${evSeq}:${++usageIdx}`, ts);
          if (u) sequenced.push({ seq: evSeq, ev: { kind: "usage", usage: u } });
        } else if (e.type === "session/compact" || e.type === "compaction") {
          const summary = typeof data.summary === "string" ? data.summary : "Context compacted.";
          sequenced.push({
            seq: evSeq,
            ev: { kind: "turn", turn: { role: "compaction", text: summary, ts } },
          });
        }
      }

      if (isProjectIgnored(cwd, env)) {
        skippedIgnored += 1;
        continue;
      }
      const conv = finishConversation({
        harness,
        rawConvId: convId,
        machine,
        cwd,
        events: sequenced.map((s) => s.ev),
        allowPrivateMode: allowPrivate,
        sinceIso: opts.since,
      });
      if (conv) conversations.push(conv);
    } catch (err) {
      problems.push(`${file}: ${(err as Error).message}`);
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
      results.push(readCordisFamily("aeven", path.join(avnHome, "sessions"), opts));
    } else if (h === "deepseek-harness") {
      const dshHome = env.DSH_HOME?.trim() || path.join(home, ".dsh");
      results.push(readCordisFamily("deepseek-harness", path.join(dshHome, "sessions"), opts));
    }
  }
  return results;
}
