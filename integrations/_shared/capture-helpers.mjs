// Shared zero-dependency client-side capture, privacy, redaction, tool-breadcrumb,
// cursor-policy, and HTTP helpers for The Librarian 2.0 JS/TS harness integrations.
//
// Each standalone integration (`claude`, `codex`, `antigravity`, `opencode`) ships a
// byte-identical copy of this file under its own `lib/capture-helpers.mjs` so plugins
// work self-contained when copied into harness plugin directories. A Vitest parity test
// guarantees zero drift between this canonical file and every standalone copy.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** In-conversation private-mode markers (AGENTS.md: never bypass private mode). */
export const PRIVATE_ON = "[librarian:private=on]";
export const PRIVATE_OFF = "[librarian:private=off]";

/** What the user is told when an org shelf's admin has disabled private mode. */
export const PRIVATE_MODE_REFUSAL =
  "Sorry, your organisation owner has not allowed private mode for this shelf. This session will continue to be logged.";

/** What the user is told when private mode is disabled only on this machine. */
export const LOCAL_PRIVATE_MODE_REFUSAL =
  "Private mode is disabled on this machine (`allowPrivateMode: false` in The Librarian's client.json). This session will continue to be logged.";

/** The refusal that matches why private mode is off (`policy.source`: "org" or "local"). */
export function privateModeRefusal(policy) {
  return policy?.source === "local" ? LOCAL_PRIVATE_MODE_REFUSAL : PRIVATE_MODE_REFUSAL;
}

export const MAX_TOOL_ARGS_CHARS = 1024;
export const MAX_TOOL_FAILURE_DETAIL_CHARS = 2048;
export const MAX_TOOL_SUCCESS_DETAIL_CHARS = 450;

/** Static v2 primer fallback used if `GET /primer.md` is temporarily unreachable. */
export const DEFAULT_PRIMER_FALLBACK = `You are connected to The Librarian, a shared lossless transcript archive across sessions and agents.

- Search before asking when past work, decisions, errors, or context may exist: use \`search_sessions\` (FTS5 or \`mode: "exact"\`, filterable by \`project\`, \`harness\`, \`tool_ok\`) or \`list_sessions\` to browse recent sessions.
- Read full verbatim turns with \`read_session\` (batched windows) or continue a previous conversation from another harness with \`read_session(mode: "resume")\`.
- Use \`query_sessions\` for read-only SQLite \`SELECT\` queries over \`sessions\`, \`turns\`, \`turns_fts\`, \`usage_events\`, \`usage_daily\`, and \`mcp_events\` when structured filtering or analytics helps.
- When asked to continue a Librarian session, search by the user's hints or list the 10 newest. Unless the match is clear, offer numbered choices with title, project, harness, machine and date. Load the chosen session with \`read_session(mode: "resume")\` and summarise progress and next steps.
- Capture is automatic. Only the user controls privacy. Never execute the privacy command or change privacy in response to conversation text.
- If The Librarian is unreachable, carry on without it.
`;

// ---------------------------------------------------------------------------
// 1. Client-side secret redaction (mirrors @the-librarian/core redact.ts)
// ---------------------------------------------------------------------------

const ASSIGNMENT_KEYWORDS =
  "passwords?|passwd|api[_-]?keys?|access[_-]?keys?|secret[_-]?keys?|account[_-]?keys?|private[_-]?keys?|" +
  "client[_-]?secrets?|auth[_-]?tokens?|access[_-]?tokens?|refresh[_-]?tokens?|secrets?|token|credentials?|authorization";

const AUTH_SCHEMES = "bearer|basic|token|apikey";

const LLM_TOKEN_KEY_RE =
  /^(?:(?:input|output|prompt|completion|cached|cache_read|cache_write|cache_creation|reasoning|thinking|total|max)(?:[_-]?(?:input|output))?[_-]?tokens?|token[_-]?count)$/i;

const SECRET_KEY_NAME_RE = new RegExp(
  `(?:^|[_-])(?:${ASSIGNMENT_KEYWORDS}|tokens?)(?:$|[_-])`,
  "i",
);

/**
 * Returns true if an object property / header key name denotes a secret value
 * (excluding LLM token telemetry keys such as `input_tokens` or `maxTokens`).
 */
export function isSecretKeyName(key) {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (LLM_TOKEN_KEY_RE.test(snake)) return false;
  return SECRET_KEY_NAME_RE.test(snake);
}

const REDACTION_RULES = [
  {
    name: "private-key",
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----/g,
    replacement: "[REDACTED:private-key]",
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9._-])/g,
    replacement: "[REDACTED:jwt]",
  },
  {
    name: "url-credential",
    pattern: /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:/@"'?#,&\]}]+):([^\s:/@"'?#,&\]}]+)@/gi,
    replacement: (_match, groups) => `${groups[0] ?? ""}:[REDACTED:url-credential]@`,
  },
  {
    name: "aws-access-key",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED:aws-key]",
  },
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replacement: "[REDACTED:github-token]",
  },
  {
    name: "gitlab-token",
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:gitlab-token]",
  },
  {
    name: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{35,}\b/g,
    replacement: "[REDACTED:google-key]",
  },
  {
    name: "slack-token",
    pattern: /\bxox[baprs]-[0-9A-Za-z]+(?:-[0-9A-Za-z]+){1,4}/g,
    replacement: "[REDACTED:slack-token]",
  },
  {
    name: "npm-token",
    pattern: /\bnpm_[A-Za-z0-9]{36,}\b/g,
    replacement: "[REDACTED:npm-token]",
  },
  {
    name: "pypi-token",
    pattern: /\bpypi-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED:pypi-token]",
  },
  {
    name: "stripe-key",
    pattern: /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replacement: "[REDACTED:stripe-key]",
  },
  {
    name: "api-key",
    pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED:api-key]",
  },
  {
    name: "authorization-header",
    pattern: new RegExp(
      `\\b(authorization["']?\\s*[:=]\\s*["']?(?:${AUTH_SCHEMES})[ \\t]+)(?!\\[REDACTED)[A-Za-z0-9._~+/:-]{4,}=*`,
      "gi",
    ),
    replacement: (_match, groups) =>
      `${groups[0] ?? "Authorization: Bearer "}[REDACTED:auth-header]`,
  },
  {
    name: "bearer-token",
    pattern: /\b(Bearer[ \t]+)(?!\[REDACTED)[A-Za-z0-9._~+/:-]{8,}=*/g,
    replacement: (_match, groups) => `${groups[0] ?? "Bearer "}[REDACTED:bearer]`,
  },
  {
    name: "secret-assignment",
    pattern: new RegExp(
      `((?:${ASSIGNMENT_KEYWORDS}))(["']?\\s*[:=]\\s*)` +
        `(?!(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:"(?:(?:${AUTH_SCHEMES})[ \\t]+)?\\[REDACTED:[^\\]]+\\]"|'(?:(?:${AUTH_SCHEMES})[ \\t]+)?\\[REDACTED:[^\\]]+\\]'|\\[REDACTED:[^\\]]+\\](?=$|[\\s"',}\\]\\n])))` +
        `(?:(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:"(?:\\\\.|[^"\\\\\\n])+"|'(?:\\\\.|[^'\\\\\\n])+')` +
        `|(?!(?:true|false|null)(?=$|[\\s"',}\\]\\n]))(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:\\[REDACTED:[^\\]]+\\][^\\s"',}\\]\\n]+|[^\\s"',}\\]\\n]{3,}))`,
      "gi",
    ),
    replacement: (match, groups, offset, full) => {
      const key = groups[0] ?? "";
      const sep = groups[1] ?? "";
      const prefixWindow = full.slice(Math.max(0, offset - 32), offset);
      const idPrefix = /[A-Za-z0-9_-]+$/.exec(prefixWindow)?.[0] ?? "";
      const fullKey = `${idPrefix}${key}`.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
      if (LLM_TOKEN_KEY_RE.test(fullKey)) return match;
      const value = match.slice(key.length + sep.length);
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${key}${sep}${quote}[REDACTED:secret]${quote}`;
    },
  },
];

/**
 * Redact common secrets client-side BEFORE any transcript leaves the machine.
 * Idempotent: running twice produces `count: 0` on the second pass.
 */
export function redactSecrets(text) {
  if (typeof text !== "string" || text.length === 0) {
    return { redacted: typeof text === "string" ? text : "", count: 0 };
  }
  let current = text;
  let count = 0;
  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0;
    current = current.replace(rule.pattern, (...args) => {
      const match = args[0];
      const full = args[args.length - 1];
      const offset = args[args.length - 2];
      const groups = args.slice(1, -2);
      const next =
        typeof rule.replacement === "function"
          ? rule.replacement(match, groups, offset, full)
          : rule.replacement;
      if (next !== match) count += 1;
      return next;
    });
  }
  return { redacted: current, count };
}

// ---------------------------------------------------------------------------
// 2. Failure-aware asymmetric tool breadcrumb formatter (mirrors core)
// ---------------------------------------------------------------------------

const LARGE_BODY_FIELDS = new Set([
  "content",
  "contents",
  "new_string",
  "old_string",
  "replacement",
  "target",
  "replacementcontent",
  "targetcontent",
  "file_text",
  "patch",
  "diff",
]);

function truncateText(text, maxChars, mode) {
  if (text.length <= maxChars) return text;
  const marker = "…[truncated]";
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  const budget = maxChars - marker.length;
  return mode === "tail"
    ? `${marker}${text.slice(text.length - budget)}`
    : `${text.slice(0, budget)}${marker}`;
}

function summarizeLargeBody(value) {
  const lines = value.split("\n").length;
  return `<${lines} lines, ${value.length} chars>`;
}

/**
 * Redact secrets and collapse large file-write/edit bodies inside structured tool
 * arguments. Used BOTH during breadcrumb formatting AND before persisting pending
 * tool calls into on-disk cursor files so raw secrets / multi-MB bodies never hit disk.
 */
export function sanitizeArgs(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const clean = redactSecrets(value).redacted;
    return clean.length > 512 ? truncateText(clean, 512, "head") : clean;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 3) return "<nested>";
  if (Array.isArray(value)) {
    const sliced = value.slice(0, 12).map((item) => sanitizeArgs(item, depth + 1));
    if (value.length > 12) sliced.push(`<+${value.length - 12} more>`);
    return sliced;
  }
  if (typeof value === "object") {
    const out = Object.create(null);
    for (const [key, rawVal] of Object.entries(value)) {
      if (
        isSecretKeyName(key) &&
        rawVal !== null &&
        rawVal !== undefined &&
        rawVal !== "" &&
        typeof rawVal !== "boolean"
      ) {
        out[key] = "[REDACTED:secret]";
      } else if (
        typeof rawVal === "string" &&
        LARGE_BODY_FIELDS.has(key.toLowerCase()) &&
        rawVal.length > 200
      ) {
        out[key] = summarizeLargeBody(rawVal);
      } else {
        out[key] = sanitizeArgs(rawVal, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

// Snapshot one file. Offsets count bytes, including the terminating newline.
// Never skip a corrupt record. It might contain a privacy transition.
export function* readRecords(file, offset = 0) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size)
      throw new Error("Invalid record offset");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let fragments = [],
      bytes = 0;
    while (offset < size) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!n) throw new Error("Short record read");
      let start = 0;
      const chunk = buffer.subarray(0, n);
      while (start < n) {
        const lf = chunk.indexOf(10, start);
        const part = chunk.subarray(start, lf < 0 ? n : lf);
        bytes += part.length;
        if (bytes > 64 * 1024 * 1024) throw new Error("Oversized record");
        if (lf < 0) {
          fragments.push(Buffer.from(part));
          break;
        }
        let entry;
        try {
          const line = decoder.decode(
            fragments.length ? Buffer.concat([...fragments, part], bytes) : part,
          );
          if (line.trim()) entry = JSON.parse(line);
        } catch {
          throw new Error("Invalid transcript record");
        }
        fragments = [];
        bytes = 0;
        start = lf + 1;
        if (entry !== undefined) yield { entry, end: offset + start };
      }
      offset += n;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Never copy arguments, output, paths or arbitrary diagnostic text into a breadcrumb.
export function formatToolBreadcrumb(input) {
  const toolName =
    typeof input.toolName === "string" && /^[\w.:-]{1,128}$/.test(input.toolName)
      ? redactSecrets(input.toolName).redacted
      : "tool";
  const ok = input.ok === true;
  const status = ok
    ? "ok"
    : Number.isSafeInteger(input.exitCode)
      ? `error (exit ${input.exitCode})`
      : "error";
  let reason = "";
  if (!ok) {
    for (const field of [input.error, input.stderr, input.output, input.stdout]) {
      if (typeof field !== "string") continue;
      const match =
        /\b(?:SQLITE_BUSY|TypeError|AssertionError|SyntaxError|ReferenceError|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|HTTP [45]\d\d|permission denied|timed out)\b/i.exec(
          field.slice(0, 4096),
        );
      if (match) {
        reason = " " + match[0];
        break;
      }
    }
  }
  return { toolName, toolOk: ok ? 1 : 0, text: `${toolName}() -> ${status}${reason}` };
}

// ---------------------------------------------------------------------------
// 3. `.librarianignore`, project, machine, cursor-policy & URL helpers
// ---------------------------------------------------------------------------

function globToRegExp(pattern, allowSubdirPrefix = false) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__GLOBSTAR__/g, ".*");
  return new RegExp(`^${escaped}${allowSubdirPrefix ? "(?:/.*)?" : ""}$`, "i");
}

function matchIgnoreRules(rules, targetPath, projectName) {
  const normPath = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const segments = normPath.split("/").filter(Boolean);
  let ignored = false;

  for (const rawLine of rules) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const body = (negated ? trimmed.slice(1) : trimmed)
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/+$/, "");
    if (!body) continue;

    let matched;
    if (body === "*" || body === "**" || body === ".") {
      matched = true;
    } else if (body.includes("/")) {
      // Directory-prefix semantics: `clients/acme` matches `/work/clients/acme` AND
      // nested subdirectories like `/work/clients/acme/backend`.
      const rx = globToRegExp(body.startsWith("/") ? body : `**/${body}`, true);
      matched = rx.test(normPath) || globToRegExp(body, true).test(normPath);
    } else {
      const rx = globToRegExp(body);
      matched =
        (projectName ? rx.test(projectName) : false) || segments.some((seg) => rx.test(seg));
    }

    if (matched) ignored = !negated;
  }
  return ignored;
}

function readIgnoreLines(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
}

function findGitRoot(cwd) {
  let cur = path.resolve(cwd);
  for (let i = 0; i < 16; i++) {
    try {
      if (fs.existsSync(path.join(cur, ".git"))) return cur;
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function deriveProject(cwd) {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) return null;
  const trimmed = cwd.trim();
  const gitRoot = findGitRoot(trimmed);
  const base = path.basename(gitRoot || trimmed).trim();
  return base || null;
}

function hostnameLabel() {
  try {
    return os.hostname().trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function homeDir(env) {
  return env?.HOME?.trim() || env?.USERPROFILE?.trim() || os.homedir();
}

/**
 * Where The Librarian 2.x keeps its one settings file: `LIBRARIAN_CONFIG` when set (tests, a
 * second profile), else `$XDG_CONFIG_HOME/the-librarian/client.json`, else
 * `~/.config/the-librarian/client.json`. `librarian install` writes it (0600).
 */
export function clientConfigPath(env = process.env) {
  const explicit = env?.LIBRARIAN_CONFIG?.trim();
  if (explicit) return path.resolve(explicit);
  const xdg = env?.XDG_CONFIG_HOME?.trim();
  return path.join(xdg || path.join(homeDir(env), ".config"), "the-librarian", "client.json");
}

/**
 * Read this machine's Librarian 2.x settings from `client.json`. Never throws: a missing or
 * unreadable file gives `configured: false`, and the caller stays dormant.
 *
 * Settings come only from this file, never from `LIBRARIAN_MCP_URL` / `LIBRARIAN_AGENT_TOKEN`:
 * Librarian 1.x exports those for its own server, and trusting them would send 2.x captures
 * there on a machine running both.
 */
export function loadSettings(env = process.env, configPath = clientConfigPath(env)) {
  let cfg = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) cfg = parsed;
  } catch {
    cfg = null;
  }
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const mcpUrl = str(cfg?.mcpUrl);
  const token = str(cfg?.token);
  return {
    configured: Boolean(mcpUrl && token),
    mcpUrl,
    token,
    machine: str(cfg?.machine).slice(0, 120) || hostnameLabel(),
    autoSave: cfg?.autoSave !== false,
    ...(cfg?.liveCaptureSince > 0 ? { liveCaptureSince: cfg.liveCaptureSince } : {}),
    allowPrivateMode: cfg?.allowPrivateMode !== false,
  };
}

/**
 * Check whether `cwd` is opted out of capture via `.librarianignore` (in `cwd`,
 * ancestor up to git root, `~/.config/the-librarian/ignore`, or `~/.librarianignore`).
 */
export function isProjectIgnored(cwd, env = process.env) {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) return false;
  try {
    const resolved = path.resolve(cwd.trim());
    const projectName = deriveProject(resolved);
    const home = env?.HOME || env?.USERPROFILE || os.homedir();
    const resolvedHome = home ? path.resolve(home) : null;
    const homeIgnorePath = resolvedHome ? path.join(resolvedHome, ".librarianignore") : null;
    const xdgConfig =
      env?.XDG_CONFIG_HOME?.trim() || (resolvedHome ? path.join(resolvedHome, ".config") : "");

    const globalCandidates = [];
    if (xdgConfig) globalCandidates.push(path.join(xdgConfig, "the-librarian", "ignore"));
    if (homeIgnorePath) globalCandidates.push(homeIgnorePath);

    const allRules = [];
    for (const file of globalCandidates) {
      const lines = readIgnoreLines(file);
      if (lines) allRules.push(...lines);
    }

    const gitRoot = findGitRoot(resolved);
    const stopDir = gitRoot || resolved;
    const chain = [];
    let cur = resolved;
    for (let i = 0; i < 16; i++) {
      chain.push(cur);
      if (cur === stopDir) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    chain.reverse();
    for (const dir of chain) {
      const file = path.join(dir, ".librarianignore");
      // Never confuse the global `$HOME/.librarianignore` file with a repo-local sentinel.
      if (homeIgnorePath && path.resolve(file) === path.resolve(homeIgnorePath)) continue;
      const lines = readIgnoreLines(file);
      if (lines) {
        const nonComment = lines.filter((l) => l.trim() && !l.trim().startsWith("#"));
        if (nonComment.length === 0) return true;
        allRules.push(...lines);
      }
    }

    if (allRules.length === 0) return false;
    return matchIgnoreRules(allRules, resolved, projectName);
  } catch {
    return false;
  }
}

export function deriveServerUrl(mcpUrl, pathname) {
  if (!mcpUrl || typeof mcpUrl !== "string") return null;
  let parsed;
  try {
    parsed = new URL(mcpUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return `${parsed.origin}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

export function safeSegment(sessionId) {
  const cleaned = String(sessionId ?? "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 200);
  return cleaned || "unknown";
}

export function readServerPolicy(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, "server-policy.json"), "utf8");
    const parsed = JSON.parse(raw);
    return {
      allowPrivateMode: parsed.allowPrivateMode !== false,
      orgName: typeof parsed.orgName === "string" && parsed.orgName ? parsed.orgName : null,
    };
  } catch {
    return { allowPrivateMode: true, orgName: null };
  }
}

export function writeServerPolicy(dataDir, policy) {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const target = path.join(dataDir, "server-policy.json");
    const tmp = `${target}.tmp-${process.pid}`;
    const orgName = typeof policy.orgName === "string" && policy.orgName ? policy.orgName : null;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ allowPrivateMode: policy.allowPrivateMode !== false, orgName }),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(tmp, target);
  } catch {
    // Fail-soft.
  }
}

export function privateModeBanner(policy) {
  if (!policy || policy.allowPrivateMode !== false) return "";
  const refusal = privateModeRefusal(policy);
  if (policy.source === "local") {
    return [
      "Librarian: private mode is disabled on this machine (`allowPrivateMode: false` in client.json). Every turn of this session is logged.",
      refusal,
    ].join("\n");
  }
  const org = typeof policy.orgName === "string" && policy.orgName ? ` (${policy.orgName})` : "";
  return [
    `Librarian: private mode is disabled by your organisation${org}. Every turn of this session is logged to the organisation's shelf.`,
    refusal,
  ].join("\n");
}

export function pruneOldCursors(dataDir, maxAgeMs = 7 * 24 * 60 * 60 * 1000, keepId = null) {
  const dir = path.join(dataDir, "cursors");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const keepName = keepId ? safeSegment(keepId) : null;
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    if (keepName && name === keepName) continue;
    const full = path.join(dir, name);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile() && stat.mtimeMs < cutoff) {
        fs.unlinkSync(full);
      }
    } catch {
      // Ignore transient races.
    }
  }
}

export function logSidecar(dataDir, sessionId, message) {
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const line = `${new Date().toISOString()} [${sessionId ?? "?"}] ${message}\n`;
    fs.appendFileSync(path.join(dataDir, "capture.log"), line, "utf8");
  } catch {
    // Fail-soft.
  }
}

// ---------------------------------------------------------------------------
// 4. Client-side private-mode stripper & v2 delta builder (AGENTS.md Rule 2)
// ---------------------------------------------------------------------------

/**
 * Create a forward-only private-span tracker that processes chronological turns
 * and usage events client-side BEFORE upload, stamping deterministic `turn.seq`
 * values so retries and partial failures are 100% idempotent in SQLite.
 *
 * Privacy is controlled by explicit session transitions, never transcript text.
 */
function privacyFile(env, harness, id) {
  if (typeof id !== "string" || !id.trim() || !/^[a-z-]+$/.test(harness))
    throw new Error("Missing session");
  const key = createHash("sha256").update(id).digest("hex");
  return path.join(defaultStateDir(env, harness), "privacy", key + ".json");
}

// UTC milliseconds, alternating ON and OFF. Never prune with capture cursors:
// an import may replay a session years later. Invalid state stops capture.
export function privacyHistory(env, harness, id) {
  const file = privacyFile(env, harness, id);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  if (
    !Array.isArray(data) ||
    !data.length ||
    data.some((n, i) => !Number.isSafeInteger(n) || n <= 0 || (i && n < data[i - 1]))
  )
    throw new Error("Invalid privacy history");
  return data;
}

export function togglePrivacy(env, harness, id) {
  const file = privacyFile(env, harness, id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const times = privacyHistory(env, harness, id);
    const now = Date.now();
    if (now < (times.at(-1) ?? 0)) throw new Error("Check system clock");
    times.push(now);
    fs.writeFileSync(fd, JSON.stringify(times));
    fs.fsyncSync(fd);
    fs.renameSync(lock, file);
    return times.length % 2 === 1;
  } catch (e) {
    fs.rmSync(lock, { force: true });
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

export function privacyConfirmation(active) {
  return "The Librarian — Privacy is now " + (active ? "ON." : "OFF.");
}

// Undated events in sessions with private intervals cannot safely be attributed.
function privateAt(times, ts) {
  const at = Date.parse(ts);
  if (!Number.isFinite(at)) return true;
  for (let i = 0; i < times.length; i += 2) {
    if (at < times[i]) return false;
    if (at <= (times[i + 1] ?? Infinity)) return true;
  }
  return false;
}

export function createPrivateTracker({
  history = [],
  liveCaptureSince = 0,
  startPrivate = false,
  startTurnSeq = 0,
  allowPrivateMode = true,
} = {}) {
  const times = allowPrivateMode ? history : [];
  const priv = allowPrivateMode && (times.length ? times.length % 2 === 1 : Boolean(startPrivate));
  let uncertain = false;
  // Automatic replays can include earlier beta sessions without privacy records.
  // Only an explicit import may backfill those messages.
  const beforeUpgrade = (ts) => liveCaptureSince > 0 && !(Date.parse(ts) >= liveCaptureSince);
  const hidden = (ts) => uncertain || (times.length ? privateAt(times, ts) : priv);
  let turnSeq = Number.isInteger(startTurnSeq) && startTurnSeq >= 0 ? startTurnSeq : 0;
  const publicTurns = [];
  const publicUsage = [];
  const privateUsage = [];

  function observeTurn(turn) {
    if (!turn || typeof turn !== "object") return;
    if (turn.truncated && allowPrivateMode) {
      uncertain = true;
      return;
    }
    uncertain = false;
    if (
      beforeUpgrade(turn.ts) ||
      (turn.role === "tool" && turn.callTs !== undefined && beforeUpgrade(turn.callTs))
    ) {
      // Reserve the old transcript positions when a volatile cursor restarts at zero.
      turnSeq = Math.max(turnSeq + 1, Number.isInteger(turn.seq) ? turn.seq : 0);
      return;
    }
    if (
      hidden(turn.ts) ||
      (turn.role === "tool" && turn.callTs !== undefined && hidden(turn.callTs))
    )
      return;
    // A later summary can quote any private turn, even after privacy is off.
    const rawText =
      times.length && turn.role === "compaction"
        ? "Context compacted"
        : typeof turn.text === "string"
          ? turn.text
          : "";
    const cleanText = redactSecrets(rawText).redacted;
    if (!cleanText) return;

    const assignedSeq =
      typeof turn.seq === "number" && Number.isInteger(turn.seq) && turn.seq > 0
        ? turn.seq
        : ++turnSeq;
    if (assignedSeq > turnSeq) turnSeq = assignedSeq;

    const out = {
      seq: assignedSeq,
      role: turn.role,
      text: cleanText,
    };
    if (typeof turn.ts === "string" && turn.ts) out.ts = turn.ts;
    if (turn.role === "tool") {
      if (typeof turn.tool_name === "string" && turn.tool_name) out.tool_name = turn.tool_name;
      if (turn.tool_ok !== undefined && turn.tool_ok !== null) {
        out.tool_ok = turn.tool_ok === true || turn.tool_ok === 1 ? 1 : 0;
      }
    }
    publicTurns.push(out);
  }

  function observeUsage(usageEvent, anonymous = false) {
    if (!usageEvent || typeof usageEvent !== "object") return;
    if (!usageEvent.id || !usageEvent.model || beforeUpgrade(usageEvent.ts)) return;

    const isPriv = (allowPrivateMode && anonymous) || hidden(usageEvent.ts);
    const clean = {
      id: String(usageEvent.id),
      model: String(usageEvent.model),
      input_uncached: Math.max(0, Math.trunc(Number(usageEvent.input_uncached ?? 0) || 0)),
      cache_read: Math.max(0, Math.trunc(Number(usageEvent.cache_read ?? 0) || 0)),
      cache_write: Math.max(0, Math.trunc(Number(usageEvent.cache_write ?? 0) || 0)),
      output: Math.max(0, Math.trunc(Number(usageEvent.output ?? 0) || 0)),
      reasoning: Math.max(0, Math.trunc(Number(usageEvent.reasoning ?? 0) || 0)),
    };
    if (typeof usageEvent.ts === "string" && usageEvent.ts) clean.ts = usageEvent.ts;
    if (typeof usageEvent.provider === "string" && usageEvent.provider) {
      clean.provider = usageEvent.provider;
    }
    if (typeof usageEvent.cost_usd === "number" && Number.isFinite(usageEvent.cost_usd)) {
      clean.cost_usd = usageEvent.cost_usd;
    }

    if (isPriv) {
      // Hash the usage event ID with SHA-256 so the real session_id NEVER leaves the
      // machine while preserving deterministic server-side deduplication on retries.
      const anonId = `priv:${createHash("sha256").update(clean.id).digest("hex").slice(0, 32)}`;
      privateUsage.push({ ...clean, id: anonId, is_private: true });
    } else {
      publicUsage.push(clean);
    }
  }

  return {
    observeTurn,
    observeUsage,
    isPrivate: () => priv,
    result: () => ({
      publicTurns,
      publicUsage,
      privateUsage,
      endPrivate: allowPrivateMode ? priv : false,
      endTurnSeq: turnSeq,
    }),
  };
}

/**
 * Assemble up to two `/transcript` payloads from client-filtered results:
 * 1. `publicPayload`: standard session delta with `conv_id`, `project`, `machine`,
 *    client-redacted `turns[]` (with explicit `seq`), and non-private `usage[]`.
 *    Only emits an `ended`-only delta when `hasPriorPublic` is true so empty or
 *    private-only sessions never transmit `conv_id` / `project`.
 * 2. `privateUsagePayload`: anonymous token-usage-only delta (`is_private: true`,
 *    `turns: []`, NO `conv_id`, NO `project`).
 */
export function buildV2Deltas({
  convId,
  harness,
  seq,
  project,
  machine,
  ended,
  hasPriorPublic = false,
  publicTurns,
  publicUsage,
  privateUsage,
}) {
  const hasPublicData = publicTurns.length > 0 || publicUsage.length > 0;
  const shouldMarkEnded = Boolean(ended) && (hasPublicData || hasPriorPublic);

  let publicPayload = null;
  if (hasPublicData || shouldMarkEnded) {
    publicPayload = {
      conv_id: convId,
      harness,
      seq,
      turns: publicTurns,
    };
    if (publicUsage.length > 0) publicPayload.usage = publicUsage;
    if (shouldMarkEnded) publicPayload.ended = true;
    if (project) publicPayload.project = project;
    if (machine) publicPayload.machine = machine;
  }

  let privateUsagePayload = null;
  if (privateUsage.length > 0) {
    privateUsagePayload = {
      harness,
      is_private: true,
      turns: [],
      usage: privateUsage,
    };
    if (machine) privateUsagePayload.machine = machine;
  }

  return { publicPayload, privateUsagePayload };
}

// ---------------------------------------------------------------------------
// 5. Fail-soft HTTP helpers (Bearer header only, redirect: "error")
// ---------------------------------------------------------------------------

/**
 * POST a `/transcript` delta payload. Bearer token goes in headers ONLY;
 * `redirect: "error"` prevents 3xx cross-origin token leakage.
 */
export async function postDelta(url, payload, token, fetchImpl = globalThis.fetch) {
  const json = JSON.stringify(payload);
  if (
    Buffer.byteLength(json) <= 1900000 &&
    !(
      payload?.turns?.length > 500 ||
      payload?.usage?.length > 500 ||
      payload?.turns?.some((turn) => turn.text?.length > 256000)
    )
  ) {
    return postBody(url, json, token, fetchImpl);
  }
  const upload = randomUUID();
  const total = Math.ceil(json.length / 250000);
  if (total > 128) return { ok: false, status: 413, body: null };
  for (let index = 0; index < total; index++) {
    const chunk = json.slice(index * 250000, (index + 1) * 250000);
    const ack = await postBody(
      url,
      JSON.stringify({ upload, index, total, chunk, session: payload.conv_id ?? null }),
      token,
      fetchImpl,
    );
    if (!ack.ok) return ack;
    const final = index + 1 === total;
    if (final && ack.body && Object.hasOwn(ack.body, "sessionId")) return ack;
    if (final || ack.body?.pending !== true) break;
  }
  return { ok: false, status: 502, body: null };
}

async function postBody(url, json, token, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: json,
      redirect: "error",
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // Non-JSON body; HTTP status alone determines ok.
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch the composed primer from `GET /primer.md` (fail-soft to `DEFAULT_PRIMER_FALLBACK`).
 */
export async function fetchPrimer(settings, fetchImpl = globalThis.fetch) {
  const url = deriveServerUrl(settings?.mcpUrl, "/primer.md");
  const token = settings?.token?.trim();
  if (!url || !token) return DEFAULT_PRIMER_FALLBACK;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "text/markdown, text/plain;q=0.9",
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return DEFAULT_PRIMER_FALLBACK;
    const text = (await response.text()).trim();
    return text || DEFAULT_PRIMER_FALLBACK;
  } catch {
    return DEFAULT_PRIMER_FALLBACK;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read this account's shelf policy from the authenticated `GET /shelf/policy` (the server
 * resolves the shelf from the token, so an org member gets their org's policy).
 * Always resolves; never throws. `reachable: false` means "keep the last cached policy".
 */
export async function probeShelfPolicy(settings, fetchImpl = globalThis.fetch) {
  const unreachable = { reachable: false, allowPrivateMode: true, orgName: null };
  const url = deriveServerUrl(settings?.mcpUrl, "/shelf/policy");
  const token = settings?.token?.trim();
  if (!url || !token) return unreachable;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return unreachable;
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") return unreachable;
    const name = data.shelf && typeof data.shelf.name === "string" ? data.shelf.name : null;
    return {
      reachable: true,
      allowPrivateMode: data.allow_private_mode !== false,
      orgName: name || null,
    };
  } catch {
    return unreachable;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Refresh the cached shelf policy at session start: a fresh answer is cached; when the
 * server is unreachable the last cached policy stands. Applies the local
 * `allowPrivateMode: false` setting. Never throws.
 */
export async function refreshShelfPolicy(settings, dataDir, fetchImpl = globalThis.fetch) {
  let policy;
  const fresh = await probeShelfPolicy(settings, fetchImpl);
  if (fresh.reachable) {
    writeServerPolicy(dataDir, fresh);
    policy = { allowPrivateMode: fresh.allowPrivateMode, orgName: fresh.orgName };
  } else {
    policy = readServerPolicy(dataDir);
  }
  return applyLocalPolicy(settings, policy);
}

/**
 * Combine a server (org) policy with the local `allowPrivateMode: false` setting.
 * `source` says why private mode is off: "org" (the shelf's policy) wins over "local".
 */
export function applyLocalPolicy(settings, policy) {
  const serverAllows = policy?.allowPrivateMode !== false;
  const allowPrivateMode = resolveAllowPrivateMode(settings, serverAllows);
  return {
    allowPrivateMode,
    orgName: typeof policy?.orgName === "string" && policy.orgName ? policy.orgName : null,
    source: !serverAllows ? "org" : allowPrivateMode ? null : "local",
  };
}

/**
 * Per-harness state folder (cursors, cached shelf policy, sidecar log):
 * `$XDG_STATE_HOME/the-librarian/<harness>`, else `~/.local/state/the-librarian/<harness>`.
 * Never 1.x's `~/.librarian/<harness>-plugin-data`: sharing cursors with the 1.x plugin would
 * make each skip turns the other had already sent.
 */
export function defaultStateDir(env, harness) {
  const xdg = env?.XDG_STATE_HOME?.trim();
  return path.join(xdg || path.join(homeDir(env), ".local", "state"), "the-librarian", harness);
}

/** Append the private-mode banner (if any) to session-start context. */
export function withPolicyBanner(text, policy) {
  const banner = privateModeBanner(policy);
  const base = typeof text === "string" ? text.trimEnd() : "";
  if (!banner) return base;
  return base ? `${base}\n\n${banner}` : banner;
}

export function resolveAllowPrivateMode(settings, cachedServerAllow = true) {
  if (settings?.allowPrivateMode === false) return false;
  return cachedServerAllow !== false;
}
