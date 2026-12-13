// Failure-aware asymmetric tool-call breadcrumb formatting (spec §5.1).
//
// - Always redacts secrets via `redactSecrets()` before formatting (plus direct
//   redaction of secret-named structured argument keys).
// - Arguments up to ~1 KB, collapsing large file-write/edit bodies to line/char counts.
// - On failure (`ok: false`): preserves error, stderr, error-matching lines, and
//   output tail within a ~2 KB priority budget so `error:`/`stderr:` are never
//   truncated away by verbose stdout.
// - On success (`ok: true`): tight summary (~450 chars), collapsing pure file
//   reads to `read_file(path, lines) -> ok`.

import { isSecretKeyName, redactSecrets } from "./redact.js";

export const MAX_TOOL_ARGS_CHARS = 1024;
export const MAX_TOOL_FAILURE_DETAIL_CHARS = 2048;
export const MAX_TOOL_SUCCESS_DETAIL_CHARS = 450;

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

const FILE_READ_TOOLS = new Set(["read_file", "read", "view_file", "get_file", "cat", "fs_read"]);

const ERROR_LINE_PATTERN =
  /\b(?:error|exception|failed|failure|fatal|panic|traceback|assertionerror|typeerror|syntaxerror|referenceerror|sqlite_[a-z_]+|err_[a-z_]+|enoent|eacces|econnrefused|etimedout|http\s+[45]\d\d)\b/i;

export interface ToolCallInput {
  toolName: string;
  args?: unknown;
  ok: boolean;
  exitCode?: number | null | undefined;
  stdout?: string | null | undefined;
  stderr?: string | null | undefined;
  error?: string | null | undefined;
  output?: string | null | undefined;
}

export interface FormattedToolBreadcrumb {
  toolName: string;
  toolOk: 0 | 1;
  text: string;
}

function truncateText(text: string, maxChars: number, mode: "head" | "tail"): string {
  if (text.length <= maxChars) return text;
  const marker = "…[truncated]";
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  const budget = maxChars - marker.length;
  if (mode === "tail") {
    return `${marker}${text.slice(text.length - budget)}`;
  }
  return `${text.slice(0, budget)}${marker}`;
}

function summarizeLargeBody(value: string): string {
  const lines = value.split("\n").length;
  return `<${lines} lines, ${value.length} chars>`;
}

function sanitizeArgs(value: unknown, depth = 0): unknown {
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
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, rawVal] of Object.entries(value as Record<string, unknown>)) {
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

function formatArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (typeof args === "string") {
    return truncateText(redactSecrets(args).redacted.trim(), MAX_TOOL_ARGS_CHARS, "head");
  }
  const sanitized = sanitizeArgs(args);
  const serialized = JSON.stringify(sanitized);
  return truncateText(redactSecrets(serialized).redacted, MAX_TOOL_ARGS_CHARS, "head");
}

function extractPathArg(args: unknown): string | null {
  if (typeof args === "string" && args.trim()) {
    return truncateText(redactSecrets(args.trim()).redacted, MAX_TOOL_ARGS_CHARS, "head");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const obj = args as Record<string, unknown>;
  for (const key of ["path", "Path", "file_path", "filePath", "AbsolutePath", "filename"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return truncateText(redactSecrets(val.trim()).redacted, MAX_TOOL_ARGS_CHARS, "head");
    }
  }
  return null;
}

/**
 * Assemble failure diagnostics within `MAX_TOOL_FAILURE_DETAIL_CHARS` using a
 * priority budget so `error:` and `stderr:` are NEVER truncated away by a large
 * stdout/output dump:
 *   1. `error:` (up to 450 chars, or full remaining budget if sole section)
 *   2. `stderr:` tail (up to 900 chars when `output` is also present, else remaining)
 *   3. `output:` matching error lines + output tail in whatever budget remains.
 */
function buildFailureDetail(input: ToolCallInput): string {
  const rawError = input.error?.trim() ? redactSecrets(input.error.trim()).redacted : "";
  const rawStderr = input.stderr?.trim() ? redactSecrets(input.stderr.trim()).redacted : "";
  const rawOutput = [input.stdout?.trim(), input.output?.trim()]
    .filter(Boolean)
    .map((s) => redactSecrets(s!).redacted)
    .join("\n");

  const sections: string[] = [];
  let remaining = MAX_TOOL_FAILURE_DETAIL_CHARS;

  const takeSection = (prefix: string, body: string, cap: number, mode: "head" | "tail"): void => {
    const sepCost = sections.length > 0 ? 1 : 0;
    const avail = Math.min(cap, remaining - sepCost);
    if (avail <= prefix.length + 1) return;
    const fitted = `${prefix}${truncateText(body, avail - prefix.length, mode)}`;
    sections.push(fitted);
    remaining -= sepCost + fitted.length;
  };

  if (rawError) {
    const cap = rawStderr || rawOutput ? 450 : remaining;
    takeSection("error: ", rawError, cap, "head");
  }

  if (rawStderr) {
    const cap = rawOutput ? Math.max(900, Math.floor(remaining * 0.55)) : remaining;
    takeSection("stderr:\n", rawStderr, cap, "tail");
  }

  if (rawOutput && remaining > 32) {
    const lines = rawOutput.split("\n");
    const matchingLines = Array.from(
      new Set(lines.filter((line) => ERROR_LINE_PATTERN.test(line))),
    );
    const sepCost = sections.length > 0 ? 1 : 0;
    const avail = remaining - sepCost - "output:\n".length;

    if (avail > 16) {
      let body: string;
      if (rawOutput.length <= avail) {
        body = rawOutput;
      } else if (matchingLines.length > 0) {
        // Reserve roughly half of the output budget for extracted error lines and half for the tail.
        const matchBudget = Math.floor(avail * 0.55);
        const matchesBlock = truncateText(matchingLines.slice(-15).join("\n"), matchBudget, "tail");
        const divider = "\n--- tail ---\n";
        const tailBudget = avail - matchesBlock.length - divider.length;
        body =
          tailBudget > 24
            ? `${matchesBlock}${divider}${truncateText(lines.slice(-25).join("\n"), tailBudget, "tail")}`
            : truncateText(matchesBlock, avail, "tail");
      } else {
        body = truncateText(rawOutput, avail, "tail");
      }
      sections.push(`output:\n${body}`);
    }
  }

  return sections.join("\n").trim();
}

function buildSuccessDetail(input: ToolCallInput): string {
  const raw = [input.output?.trim(), input.stdout?.trim()].filter(Boolean).join("\n");
  if (!raw) return "";
  const clean = redactSecrets(raw).redacted.replace(/\s+/g, " ").trim();
  return truncateText(clean, MAX_TOOL_SUCCESS_DETAIL_CHARS, "head");
}

/**
 * Format a tool invocation + outcome into a redacted, failure-aware breadcrumb
 * suitable for storing in `turns` (`role = 'tool'`).
 */
export function formatToolBreadcrumb(input: ToolCallInput): FormattedToolBreadcrumb {
  const toolName = input.toolName.trim() || "tool";
  const toolOk: 0 | 1 = input.ok ? 1 : 0;

  // Collapse pure file reads on success into a tight single-line record.
  if (input.ok && FILE_READ_TOOLS.has(toolName.toLowerCase())) {
    const targetPath = extractPathArg(input.args);
    const rawBody = input.output ?? input.stdout ?? "";
    const lineCount = rawBody ? rawBody.split("\n").length : 0;
    const sizeHint = lineCount > 0 ? `, ${lineCount} lines` : "";
    const label = targetPath ? `${targetPath}${sizeHint}` : formatArgs(input.args);
    return {
      toolName,
      toolOk: 1,
      text: `${toolName}(${label}) -> ok`,
    };
  }

  const argsText = formatArgs(input.args);
  const exitSuffix =
    input.exitCode !== undefined && input.exitCode !== null ? ` (exit ${input.exitCode})` : "";
  const status = input.ok ? `ok${exitSuffix}` : `error${exitSuffix}`;
  const header = `${toolName}(${argsText}) -> ${status}`;

  const detail = input.ok ? buildSuccessDetail(input) : buildFailureDetail(input);
  return {
    toolName,
    toolOk,
    text: detail ? `${header}\n${detail}` : header,
  };
}
