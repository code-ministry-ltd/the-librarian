// Historical v2 transcript + tool-breadcrumb + token-usage readers for `librarian import`.
// Supports all 8 harnesses: Claude Code, Codex, OpenCode, Pi, Hermes, Antigravity,
// Aeven, and DeepSeek Harness.
//
// Invariants:
// - Client-side secret redaction via `@the-librarian/core` `redactSecrets`.
// - Client-side `.librarianignore` filtering.
// - Client-side private-mode stripping: prose, tool breadcrumbs, project, and real
//   session_id are dropped inside `[librarian:private=on]` spans; anonymous SHA-256
//   `priv:<32hex>` usage events are preserved for token analytics.
// - Non-UUID session IDs are namespaced `<harness>:<machine>:<rawId>` so multi-machine
//   historical imports never collide, while UUID IDs stay canonical for idempotent merge.
// - Fail-soft: corrupt files or missing databases are recorded in `problems[]` and skipped.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  formatToolBreadcrumb,
  redactSecrets,
  type TranscriptTurnInput,
  type UsageEventInput,
} from "@the-librarian/core";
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

function anonUsageId(rawId: string): string {
  const hex = crypto.createHash("sha256").update(rawId, "utf8").digest("hex").slice(0, 32);
  return `priv:${hex}`;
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

  let priv = false;
  let seq = 0;
  let maxTs = "";
  const publicTurns: TranscriptTurnInput[] = [];
  const publicUsage: UsageEventInput[] = [];
  const privateUsage: UsageEventInput[] = [];

  for (const ev of opts.events) {
    if (ev.kind === "turn" && ev.turn) {
      const t = ev.turn;
      if (t.ts && t.ts > maxTs) maxTs = t.ts;
      if (t.truncated && opts.allowPrivateMode) {
        priv = true;
        continue;
      }
      const hasOn = t.text.includes(PRIVATE_ON);
      const hasOff = t.text.includes(PRIVATE_OFF);
      const isMarker = hasOn || hasOff;
      if (opts.allowPrivateMode && isMarker) {
        const onAt = hasOn ? t.text.lastIndexOf(PRIVATE_ON) : -1;
        const offAt = hasOff ? t.text.lastIndexOf(PRIVATE_OFF) : -1;
        priv = onAt > offAt;
      }
      if (opts.allowPrivateMode && (priv || isMarker)) continue;

      const clean = redactSecrets(t.text).redacted.trim();
      if (!clean) continue;
      seq += 1;
      publicTurns.push({
        seq,
        role: t.role,
        text: clean,
        ts: t.ts,
        ...(t.tool_name ? { tool_name: t.tool_name } : {}),
        ...(t.tool_ok !== undefined ? { tool_ok: t.tool_ok } : {}),
      });
    } else if (ev.kind === "usage" && ev.usage) {
      const u = ev.usage;
      if (u.ts && u.ts > maxTs) maxTs = u.ts;
      if (opts.allowPrivateMode && priv) {
        privateUsage.push({
          ...u,
          id: anonUsageId(u.id),
          is_private: true,
        });
      } else {
        publicUsage.push(u);
      }
    }
  }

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
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
              const prose: string[] = [];
              for (const b of msg.content) {
                if (!isRecord(b)) continue;
                if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
                  prose.push(b.text.trim());
                } else if (b.type === "tool_result") {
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
              if (prose.length > 0) {
                events.push({ kind: "turn", turn: { role: "user", text: prose.join("\n"), ts } });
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

        if (cwd && isProjectIgnored(cwd, env)) {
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
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
      let convId: string | undefined;
      let cwd: string | undefined;
      let model = "unknown";
      let subagent = false;
      let usageIdx = 0;
      const pendingCalls = new Map<string, { name: string; args: unknown }>();
      const events: RawImportEvent[] = [];

      for (const e of jsonLines(file)) {
        if (!isRecord(e) || !isRecord(e.payload)) continue;
        const p = e.payload;
        const ts = toIso(e.timestamp) ?? new Date().toISOString();

        if (e.type === "session_meta") {
          if (typeof p.id === "string") convId ??= p.id;
          if (typeof p.cwd === "string") cwd ??= p.cwd;
          if (typeof p.model === "string" && p.model.trim()) model = p.model.trim();
          if (isRecord(p.source) && "subagent" in p.source) subagent = true;
          continue;
        }
        if (e.type === "turn_context") {
          if (typeof p.model === "string" && p.model.trim()) model = p.model.trim();
          if (typeof p.cwd === "string" && !cwd) cwd = p.cwd;
          continue;
        }
        if (e.type === "event_msg" && p.type === "context_compacted") {
          events.push({
            kind: "turn",
            turn: { role: "compaction", text: "Context compacted.", ts },
          });
          continue;
        }
        if (e.type === "event_msg" && p.type === "user_message" && typeof p.message === "string") {
          const text = p.message.trim();
          if (text) events.push({ kind: "turn", turn: { role: "user", text, ts } });
          continue;
        }
        if (e.type === "event_msg" && p.type === "token_count" && isRecord(p.info)) {
          const last = isRecord(p.info.last_token_usage) ? p.info.last_token_usage : null;
          if (last) {
            const totalIn = nonNegInt(last.input_tokens);
            const cached = nonNegInt(last.cached_input_tokens);
            const inputUncached = Math.max(0, totalIn - cached);
            const output = nonNegInt(last.output_tokens);
            const reasoning = nonNegInt(last.reasoning_output_tokens);
            if (inputUncached + cached + output + reasoning > 0) {
              usageIdx += 1;
              events.push({
                kind: "usage",
                usage: {
                  id: `${convId ?? path.basename(file)}:tc-${usageIdx}`,
                  model,
                  provider: "openai",
                  ts,
                  input_uncached: inputUncached,
                  cache_read: cached,
                  cache_write: 0,
                  output,
                  reasoning,
                },
              });
            }
          }
          continue;
        }
        if (e.type === "response_item") {
          if (p.type === "message" && p.role === "assistant") {
            const text = textBlocks(p.content, "output_text");
            if (text) events.push({ kind: "turn", turn: { role: "assistant", text, ts } });
          } else if (p.type === "function_call" && typeof p.call_id === "string") {
            pendingCalls.set(p.call_id, {
              name: typeof p.name === "string" ? p.name : "tool",
              args: p.arguments,
            });
          } else if (p.type === "function_call_output" && typeof p.call_id === "string") {
            const call = pendingCalls.get(p.call_id);
            pendingCalls.delete(p.call_id);
            const outText = typeof p.output === "string" ? p.output : extractResultText(p.output);
            const isErr = /\b(?:exit code [1-9]|error:|traceback|failed)\b/i.test(outText);
            const bc = formatToolBreadcrumb({
              toolName: call?.name ?? "tool",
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
      }

      if (subagent || !convId) continue;
      if (cwd && isProjectIgnored(cwd, env)) {
        skippedIgnored += 1;
        continue;
      }
      const conv = finishConversation({
        harness: "codex",
        rawConvId: convId,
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

  return { harness: "codex", conversations, skippedIgnored, problems, source: root };
}

// ── 3. Pi: ~/.pi/agent/sessions/<folder>/<ts>_<id>.jsonl ──────────────────────

function readPiHistory(opts: ReadHarnessOptions = {}): HarnessReadResult {
  const env = opts.env ?? process.env;
  const home = opts.home ?? resolveHome(env);
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
          const textParts: string[] = [];
          for (const part of parts) {
            if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
              textParts.push(part.text.trim());
            } else if (part.type === "tool") {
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
          }
          if (textParts.length > 0) {
            events.push({
              kind: "turn",
              turn: { role: info.role, text: textParts.join("\n"), ts },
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
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
  const machine = opts.machine ?? resolveMachine(undefined, env);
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

  const conversations: ImportedConversation[] = [];
  const problems: string[] = [];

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

      try {
        const events: RawImportEvent[] = [];
        let hasUserExplicit = false;
        for (const e of jsonLines(file)) {
          if (!isRecord(e)) continue;
          const ts = toIso(e.timestamp) ?? new Date().toISOString();
          const truncated =
            Array.isArray(e.truncated_fields) && e.truncated_fields.includes("content");
          if (e.type === "USER_INPUT" && e.source === "USER_EXPLICIT") {
            hasUserExplicit = true;
            const raw = typeof e.content === "string" ? e.content.trim() : "";
            if (raw || truncated) {
              events.push({ kind: "turn", turn: { role: "user", text: raw, ts, truncated } });
            }
          } else if (e.type === "PLANNER_RESPONSE") {
            const raw = typeof e.content === "string" ? e.content.trim() : "";
            if (raw || truncated) {
              events.push({ kind: "turn", turn: { role: "assistant", text: raw, ts, truncated } });
            }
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
    skippedIgnored: 0,
    problems,
    source: brains[0] ?? null,
  };
}

// ── 7 & 8. Cordis (Aeven & DeepSeek Harness): $AVN_HOME / $DSH_HOME sessions ──

function readCordisFamily(
  harness: "aeven" | "deepseek-harness",
  rootDir: string,
  opts: ReadHarnessOptions,
): HarnessReadResult {
  const env = opts.env ?? process.env;
  const machine = opts.machine ?? resolveMachine(undefined, env);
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
        ? zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")
        : fs.readFileSync(file, "utf8");
      const convId = path.basename(file).replace(/\.jsonl(?:\.gz)?$/, "");
      let cwd: string | undefined;
      const events: RawImportEvent[] = [];

      for (const line of rawText.split("\n")) {
        if (!line.trim()) continue;
        let e: unknown;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(e)) continue;
        const ts = toIso(e.time ?? e.timestamp) ?? new Date().toISOString();
        const data = isRecord(e.data) ? e.data : {};
        if (e.type === "session/header" || e.type === "session/meta") {
          if (typeof data.cwd === "string") cwd ??= data.cwd;
        } else if (e.type === "user/message") {
          const text = textBlocks(data.content, "text");
          if (text) events.push({ kind: "turn", turn: { role: "user", text, ts } });
        } else if (e.type === "assistant/message") {
          const msg = isRecord(data.message) ? data.message : data;
          const text = textBlocks(msg.content, "text");
          if (text) events.push({ kind: "turn", turn: { role: "assistant", text, ts } });
        } else if (e.type === "session/compact" || e.type === "compaction") {
          const summary = typeof data.summary === "string" ? data.summary : "Context compacted.";
          events.push({ kind: "turn", turn: { role: "compaction", text: summary, ts } });
        }
      }

      if (cwd && isProjectIgnored(cwd, env)) {
        skippedIgnored += 1;
        continue;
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
