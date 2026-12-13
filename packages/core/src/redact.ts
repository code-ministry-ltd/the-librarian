// Conservative, linear-time, zero-dependency secret redactor ported from v1
// `grooming-redaction.ts` and hardened for JSON-serialized tool arguments and
// LLM token telemetry prose. Runs both client-side (before upload) and
// server-side (defense-in-depth).
//
// Every rule carries `(?!\[REDACTED)` guards or disjoint prefixes so re-running
// `redactSecrets()` on already-redacted text is an exact no-op (`count: 0`).

type Replacer =
  string | ((match: string, groups: string[], offset: number, full: string) => string);

interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: Replacer;
}

// Excludes plural `tokens` (which matches LLM telemetry like `input_tokens: 1200`
// and `max_tokens=4096` in agent transcripts) while still catching `auth_token(s)`,
// `access_token(s)`, and singular `token`.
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
 * (excluding LLM token-usage telemetry fields such as `input_tokens` or `maxTokens`).
 */
export function isSecretKeyName(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  const snake = trimmed.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  if (LLM_TOKEN_KEY_RE.test(snake)) return false;
  return SECRET_KEY_NAME_RE.test(snake);
}

const RULES: readonly RedactionRule[] = [
  // Multi-token and structured rules run BEFORE `secret-assignment` so an
  // unquoted assignment like `PRIVATE_KEY=-----BEGIN ...` or `auth_token: Bearer <tok>`
  // never has its sentinel prefix eaten before the full secret is matched.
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
    replacement: (_match, [prefix = ""]) => `${prefix}:[REDACTED:url-credential]@`,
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
    // Matches RFC 9110 `Authorization: Bearer|Basic|Token|ApiKey <cred>` in any casing,
    // including JSON-serialized headers (`{"authorization":"bearer <tok>"}`) and
    // colon-delimited credentials (`key_id:key_secret`).
    name: "authorization-header",
    pattern: new RegExp(
      `\\b(authorization["']?\\s*[:=]\\s*["']?(?:${AUTH_SCHEMES})[ \\t]+)(?!\\[REDACTED)[A-Za-z0-9._~+/:-]{4,}=*`,
      "gi",
    ),
    replacement: (_match, [prefix = "Authorization: Bearer "]) => `${prefix}[REDACTED:auth-header]`,
  },
  {
    // Matches standalone `Bearer <token>` (case-sensitive outside headers to
    // avoid prose false positives like "the bearer of bad news").
    name: "bearer-token",
    pattern: /\b(Bearer[ \t]+)(?!\[REDACTED)[A-Za-z0-9._~+/:-]{8,}=*/g,
    replacement: (_match, [prefix = "Bearer "]) => `${prefix}[REDACTED:bearer]`,
  },
  {
    // Anchors directly at the keyword (preserving linear-time matching over
    // arbitrary-length prefixes such as `SERVICE_..._API_KEY=...`), handles
    // JSON/YAML quoted keys (`{"password":"..."}`), escaped quotes inside
    // quoted strings, and quoted or unquoted `<scheme> <credential>` values.
    // The top-level negative lookahead skips already-redacted values cleanly
    // without allowing backtracking onto bare scheme words or trailing suffixes.
    name: "secret-assignment",
    pattern: new RegExp(
      `((?:${ASSIGNMENT_KEYWORDS}))(["']?\\s*[:=]\\s*)` +
        `(?!(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:"(?:(?:${AUTH_SCHEMES})[ \\t]+)?\\[REDACTED:[^\\]]+\\]"|'(?:(?:${AUTH_SCHEMES})[ \\t]+)?\\[REDACTED:[^\\]]+\\]'|\\[REDACTED:[^\\]]+\\](?=$|[\\s"',}\\]\\n])))` +
        `(?:(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:"(?:\\\\.|[^"\\\\\\n])+"|'(?:\\\\.|[^'\\\\\\n])+')` +
        `|(?!(?:true|false|null)(?=$|[\\s"',}\\]\\n]))(?:(?:${AUTH_SCHEMES})[ \\t]+)?(?:\\[REDACTED:[^\\]]+\\][^\\s"',}\\]\\n]+|[^\\s"',}\\]\\n]{3,}))`,
      "gi",
    ),
    replacement: (match, [key = "", sep = ""], offset, full) => {
      // Inspect the full preceding identifier token (if any) so we never corrupt
      // LLM token-count telemetry (`input_token=1200`, `cacheReadToken: 800`).
      const prefixWindow = full.slice(Math.max(0, offset - 32), offset);
      const idPrefix = /[A-Za-z0-9_-]+$/.exec(prefixWindow)?.[0] ?? "";
      const fullKey = `${idPrefix}${key}`.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
      if (LLM_TOKEN_KEY_RE.test(fullKey)) {
        return match;
      }
      const value = match.slice(key.length + sep.length);
      const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
      return `${key}${sep}${quote}[REDACTED:secret]${quote}`;
    },
  },
];

export interface RedactionResult {
  /** Input string with detected secrets replaced by `[REDACTED:…]` markers. */
  redacted: string;
  /** Number of secret matches replaced across all rules. */
  count: number;
}

/**
 * Redact known secret shapes from `text`. Pure, linear-time, and idempotent:
 * re-running over already-redacted output returns `{ redacted: text, count: 0 }`.
 */
export function redactSecrets(text: string): RedactionResult {
  let redacted = text;
  let count = 0;

  for (const rule of RULES) {
    rule.pattern.lastIndex = 0;
    redacted = redacted.replace(rule.pattern, (match, ...args) => {
      // Guard against trailing `groups` object if a rule ever uses named capture groups.
      const positional = typeof args.at(-1) === "object" ? args.slice(0, -1) : args;
      const full = positional.at(-1) as string;
      const offset = positional.at(-2) as number;
      const groups = positional.slice(0, -2) as string[];
      const replacement =
        typeof rule.replacement === "function"
          ? rule.replacement(match, groups, offset, full)
          : rule.replacement;
      if (replacement !== match) {
        count += 1;
      }
      return replacement;
    });
  }

  return { redacted, count };
}
