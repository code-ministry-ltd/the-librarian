"""Client-side secret redaction, failure-aware tool breadcrumbs, `.librarianignore`,
and anonymous private usage helpers for The Librarian 2.0 Hermes plugin.

Pure Python stdlib only — zero external dependencies. Mirrors the exact rules in
`integrations/_shared/capture-helpers.mjs` and `packages/core/src/{redact,tool-breadcrumb}.ts`.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import socket
import tempfile
import time
from collections.abc import Mapping
from datetime import datetime
from pathlib import Path
from typing import Any

from .capture_state import read_capture_state

PRIVATE_ON = "[librarian:private=on]"
PRIVATE_OFF = "[librarian:private=off]"

#: What the user is told when an org shelf's admin has disabled private mode
#: (kept identical to ``PRIVATE_MODE_REFUSAL`` in the JS capture helpers).
PRIVATE_MODE_REFUSAL = (
    "Sorry, your organisation owner has not allowed private mode for this shelf. "
    "This session will continue to be logged."
)


#: Hermes's local setting applies to this profile.
LOCAL_PRIVATE_MODE_DISABLED = (
    "Private mode is disabled for this Hermes profile (`LIBRARIAN_ALLOW_PRIVATE_MODE=false`)."
)
LOCAL_PRIVATE_MODE_REFUSAL = (
    LOCAL_PRIVATE_MODE_DISABLED + " This session will continue to be logged."
)


def private_mode_refusal(source: str | None) -> str:
    """The refusal matching why private mode is off (``"org"`` or ``"local"``)."""
    return LOCAL_PRIVATE_MODE_REFUSAL if source == "local" else PRIVATE_MODE_REFUSAL


def private_mode_banner(
    allow_private_mode: bool, org_name: str | None = None, source: str | None = "org"
) -> str:
    """Session-context banner shown only when private mode is disabled (org policy or local)."""
    if allow_private_mode:
        return ""
    if source == "local":
        policy = LOCAL_PRIVATE_MODE_DISABLED
    else:
        org = f" ({org_name})" if org_name else ""
        policy = f"private mode is disabled by your organisation{org}."
    return f"Librarian: {policy} Capture pauses for conversations that are already private."


MAX_TOOL_ARGS_CHARS = 1024
MAX_TOOL_FAILURE_DETAIL_CHARS = 2048
MAX_TOOL_SUCCESS_DETAIL_CHARS = 450

# ---------------------------------------------------------------------------
# 1. Client-side secret redaction (mirrors packages/core/src/redact.ts)
# ---------------------------------------------------------------------------

_ASSIGNMENT_KEYWORDS = (
    r"passwords?|passwd|api[_-]?keys?|access[_-]?keys?|secret[_-]?keys?|"
    r"account[_-]?keys?|private[_-]?keys?|client[_-]?secrets?|auth[_-]?tokens?|"
    r"access[_-]?tokens?|refresh[_-]?tokens?|secrets?|token|credentials?|authorization"
)
_AUTH_SCHEMES = r"bearer|basic|token|apikey"

_LLM_TOKEN_KEY_RE = re.compile(
    r"^(?:(?:input|output|prompt|completion|cached|cache_read|cache_write|"
    r"cache_creation|reasoning|thinking|total|max)(?:[_-]?(?:input|output))?"
    r"[_-]?tokens?|token[_-]?count)$",
    re.IGNORECASE,
)

_SECRET_KEY_NAME_RE = re.compile(
    rf"(?:^|[_-])(?:{_ASSIGNMENT_KEYWORDS}|tokens?)(?:$|[_-])",
    re.IGNORECASE,
)

_CAMEL_TO_SNAKE_RE = re.compile(r"([a-z0-9])([A-Z])")
_ID_PREFIX_RE = re.compile(r"[A-Za-z0-9_-]+$")


def is_secret_key_name(key: str) -> bool:
    """True when an argument/header key name denotes a secret value
    (excluding LLM token telemetry keys such as ``input_tokens``)."""
    if not isinstance(key, str):
        return False
    trimmed = key.strip()
    if not trimmed:
        return False
    snake = _CAMEL_TO_SNAKE_RE.sub(r"\1_\2", trimmed)
    if _LLM_TOKEN_KEY_RE.match(snake):
        return False
    return bool(_SECRET_KEY_NAME_RE.search(snake))


_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY-----"
    r"(?:(?!-----BEGIN )[\s\S])*?"
    r"-----END [A-Z0-9 ]{0,64}PRIVATE KEY-----"
)
_JWT_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9._-])"
)
_URL_CRED_RE = re.compile(
    r"\b([a-z][a-z0-9+.-]{0,31}://[^\s:/@\"'?#,&\]}]+):([^\s:/@\"'?#,&\]}]+)@",
    re.IGNORECASE,
)
_AWS_KEY_RE = re.compile(r"\bAKIA[0-9A-Z]{16}\b")
_GITHUB_TOKEN_RE = re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b")
_GITLAB_TOKEN_RE = re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b")
_GOOGLE_KEY_RE = re.compile(r"\bAIza[0-9A-Za-z_-]{35,}\b")
_SLACK_TOKEN_RE = re.compile(r"\bxox[baprs]-[0-9A-Za-z]+(?:-[0-9A-Za-z]+){1,4}")
_NPM_TOKEN_RE = re.compile(r"\bnpm_[A-Za-z0-9]{36,}\b")
_PYPI_TOKEN_RE = re.compile(r"\bpypi-[A-Za-z0-9_-]{16,}\b")
_STRIPE_KEY_RE = re.compile(r"\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b")
_API_KEY_RE = re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b")
_AUTH_HEADER_RE = re.compile(
    rf"\b(authorization[\"']?\s*[:=]\s*[\"']?(?:{_AUTH_SCHEMES})[ \t]+)"
    r"(?!\[REDACTED)[A-Za-z0-9._~+/:-]{4,}=*",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\b(Bearer[ \t]+)(?!\[REDACTED)[A-Za-z0-9._~+/:-]{8,}=*")
_SECRET_ASSIGN_RE = re.compile(
    rf"((?:{_ASSIGNMENT_KEYWORDS}))([\"']?\s*[:=]\s*)"
    rf"(?!(?:(?:{_AUTH_SCHEMES})[ \t]+)?"
    rf"(?:\"(?:(?:{_AUTH_SCHEMES})[ \t]+)?\[REDACTED:[^\]]+\]\""
    rf"|'(?:(?:{_AUTH_SCHEMES})[ \t]+)?\[REDACTED:[^\]]+\]'"
    rf"|\[REDACTED:[^\]]+\](?=$|[\s\"',}}\]\n])))"
    rf"(?:(?:(?:{_AUTH_SCHEMES})[ \t]+)?(?:\"(?:\\.|[^\"\\\n])+\"|'(?:\\.|[^'\\\n])+')"
    rf"|(?!(?:true|false|null)(?=$|[\s\"',}}\]\n]))(?:(?:{_AUTH_SCHEMES})[ \t]+)?"
    rf"(?:\[REDACTED:[^\]]+\][^\s\"',}}\]\n]+|[^\s\"',}}\]\n]{{3,}}))",
    re.IGNORECASE,
)

_STATIC_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (_PRIVATE_KEY_RE, "[REDACTED:private-key]"),
    (_JWT_RE, "[REDACTED:jwt]"),
    (_AWS_KEY_RE, "[REDACTED:aws-key]"),
    (_GITHUB_TOKEN_RE, "[REDACTED:github-token]"),
    (_GITLAB_TOKEN_RE, "[REDACTED:gitlab-token]"),
    (_GOOGLE_KEY_RE, "[REDACTED:google-key]"),
    (_SLACK_TOKEN_RE, "[REDACTED:slack-token]"),
    (_NPM_TOKEN_RE, "[REDACTED:npm-token]"),
    (_PYPI_TOKEN_RE, "[REDACTED:pypi-token]"),
    (_STRIPE_KEY_RE, "[REDACTED:stripe-key]"),
    (_API_KEY_RE, "[REDACTED:api-key]"),
)


def redact_secrets(text: str) -> tuple[str, int]:
    """Redact common secrets client-side before upload. Idempotent."""
    if not isinstance(text, str) or not text:
        return (text if isinstance(text, str) else "", 0)

    current = text
    count = 0

    for pattern, replacement in _STATIC_RULES:
        current, n = pattern.subn(replacement, current)
        count += n

    current, n = _URL_CRED_RE.subn(r"\1:[REDACTED:url-credential]@", current)
    count += n

    current, n = _AUTH_HEADER_RE.subn(r"\1[REDACTED:auth-header]", current)
    count += n

    current, n = _BEARER_RE.subn(r"\1[REDACTED:bearer]", current)
    count += n

    def _replace_assign(m: re.Match[str]) -> str:
        nonlocal count
        full = m.string
        offset = m.start()
        key = m.group(1) or ""
        sep = m.group(2) or ""
        prefix_window = full[max(0, offset - 32) : offset]
        prefix_m = _ID_PREFIX_RE.search(prefix_window)
        id_prefix = prefix_m.group(0) if prefix_m else ""
        full_key = _CAMEL_TO_SNAKE_RE.sub(r"\1_\2", f"{id_prefix}{key}")
        if _LLM_TOKEN_KEY_RE.match(full_key):
            return m.group(0)
        value = m.group(0)[len(key) + len(sep) :]
        quote = '"' if value.startswith('"') else "'" if value.startswith("'") else ""
        replaced = f"{key}{sep}{quote}[REDACTED:secret]{quote}"
        if replaced != m.group(0):
            count += 1
        return replaced

    current = _SECRET_ASSIGN_RE.sub(_replace_assign, current)
    return current, count


# ---------------------------------------------------------------------------
# 2. Failure-aware ~2 KB tool breadcrumb formatter
# ---------------------------------------------------------------------------

_LARGE_BODY_FIELDS = frozenset(
    {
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
    }
)


def _truncate_text(text: str, max_chars: int, mode: str = "head") -> str:
    if len(text) <= max_chars:
        return text
    marker = "…[truncated]"
    if max_chars <= len(marker):
        return text[: max(0, max_chars)]
    budget = max_chars - len(marker)
    if mode == "tail":
        return f"{marker}{text[-budget:]}"
    return f"{text[:budget]}{marker}"


def _summarize_large_body(value: str) -> str:
    lines = value.count("\n") + 1
    return f"<{lines} lines, {len(value)} chars>"


def sanitize_args(value: Any, depth: int = 0) -> Any:
    """Redact secrets and collapse large file-write/edit bodies in tool args."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        clean, _ = redact_secrets(value)
        return _truncate_text(clean, 512, "head") if len(clean) > 512 else clean
    if depth >= 3:
        return "<nested>"
    if isinstance(value, list):
        sliced = [sanitize_args(item, depth + 1) for item in value[:12]]
        if len(value) > 12:
            sliced.append(f"<+{len(value) - 12} more>")
        return sliced
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, raw_v in value.items():
            key = str(k)
            if (
                is_secret_key_name(key)
                and raw_v is not None
                and raw_v != ""
                and not isinstance(raw_v, bool)
            ):
                out[key] = "[REDACTED:secret]"
            elif isinstance(raw_v, str) and key.lower() in _LARGE_BODY_FIELDS and len(raw_v) > 200:
                out[key] = _summarize_large_body(raw_v)
            else:
                out[key] = sanitize_args(raw_v, depth + 1)
        return out
    return str(value)


def format_tool_breadcrumb(
    tool_name: str,
    args: Any = None,
    *,
    ok: bool = True,
    exit_code: int | None = None,
    stdout: str | None = None,
    stderr: str | None = None,
    error: str | None = None,
    output: str | None = None,
) -> dict[str, Any]:
    """Only copy a safe name, status and recognised diagnostic category."""
    clean_name = (
        redact_secrets(tool_name)[0]
        if re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", tool_name)
        else "tool"
    )
    succeeded = ok and exit_code in (None, 0)
    tool_ok = int(succeeded)
    status = (
        "ok" if succeeded else f"error (exit {exit_code})" if exit_code is not None else "error"
    )
    text = f"{clean_name}() -> {status}"
    if not succeeded:
        for part in (error, stderr, output, stdout):
            if isinstance(part, str):
                match = re.search(
                    r"\b(?:SQLITE_BUSY|TypeError|AssertionError|SyntaxError"
                    r"|ReferenceError|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT"
                    r"|HTTP [45]\d\d|permission denied|timed out)\b",
                    part[:4096],
                    re.I,
                )
                if match:
                    text += " " + match[0]
                    break
    return {"tool_name": clean_name, "tool_ok": tool_ok, "text": text}


# ---------------------------------------------------------------------------
# 3. Project / machine derivation, `.librarianignore`, and anonymous usage IDs
# ---------------------------------------------------------------------------


def _find_git_root(cwd: Path) -> Path | None:
    cur = cwd.resolve()
    for _ in range(16):
        try:
            if (cur / ".git").exists():
                return cur
        except OSError:
            return None
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return None


def derive_project(cwd: str | None, *, git_only: bool = False) -> str | None:
    """Return the git repo basename (or, unless ``git_only``, the cwd basename)."""
    if not cwd or not isinstance(cwd, str) or not cwd.strip():
        return None
    try:
        resolved = Path(cwd.strip()).resolve()
        git_root = _find_git_root(resolved)
        if git_only and git_root is None:
            return None
        label = (git_root or resolved).name.strip()[:200]
        return label or None
    except OSError:
        return None


def derive_machine(override: str | None = None) -> str:
    """Resolve machine label (configured ``machine`` -> hostname)."""
    if isinstance(override, str) and override.strip():
        return override.strip()[:120]
    try:
        return socket.gethostname().strip()[:120] or "unknown"
    except OSError:
        return "unknown"


def _glob_to_regex(pattern: str, *, allow_subdir_prefix: bool = False) -> re.Pattern[str]:
    out = ["^"]
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                out.append(".*")
                i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(ch))
            i += 1
    out.append("(?:/.*)?$" if allow_subdir_prefix else "$")
    return re.compile("".join(out), re.IGNORECASE)


def _evaluate_ignore_rules(
    rules: list[str],
    target_path: str,
    project_name: str | None,
) -> bool:
    norm = target_path.replace("\\", "/").rstrip("/")
    segments = [seg for seg in norm.split("/") if seg]
    ignored = False
    for raw in rules:
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        negated = line.startswith("!")
        body = (line[1:] if negated else line).strip().replace("\\", "/").rstrip("/")
        if not body:
            continue
        if body in ("*", "**", "."):
            matched = True
        elif "/" in body:
            rx = _glob_to_regex(
                body if body.startswith("/") else f"**/{body}", allow_subdir_prefix=True
            )
            matched = bool(
                rx.match(norm) or _glob_to_regex(body, allow_subdir_prefix=True).match(norm)
            )
        else:
            rx = _glob_to_regex(body)
            matched = bool(
                (project_name and rx.match(project_name)) or any(rx.match(seg) for seg in segments)
            )
        if matched:
            ignored = not negated
    return ignored


def _read_lines(path: Path) -> list[str] | None:
    try:
        return path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None


def is_project_ignored(cwd: str | None, env: Mapping[str, str] | None = None) -> bool:
    """Check global (`~/.config/the-librarian/ignore`, `~/.librarianignore`) and
    repo-local `.librarianignore` files (walking up to git root, never confusing
    `$HOME/.librarianignore` with a repo-local sentinel). Mirrors
    `integrations/_shared/capture-helpers.mjs` semantics verbatim."""
    if not cwd or not isinstance(cwd, str) or not cwd.strip():
        return False
    try:
        resolved = Path(cwd.strip()).resolve()
        project_name = derive_project(str(resolved))
        source = env if env is not None else os.environ
        home_raw = source.get("HOME") or source.get("USERPROFILE") or str(Path.home())
        resolved_home = Path(home_raw).resolve() if home_raw else None
        home_ignore = resolved_home / ".librarianignore" if resolved_home else None
        xdg_raw = (source.get("XDG_CONFIG_HOME") or "").strip()
        xdg_config = (
            Path(xdg_raw) if xdg_raw else (resolved_home / ".config" if resolved_home else None)
        )

        all_rules: list[str] = []
        if xdg_config:
            lines = _read_lines(xdg_config / "the-librarian" / "ignore")
            if lines:
                all_rules.extend(lines)
        if home_ignore:
            lines = _read_lines(home_ignore)
            if lines:
                all_rules.extend(lines)

        git_root = _find_git_root(resolved)
        stop_dir = git_root or resolved
        chain: list[Path] = []
        cur = resolved
        for _ in range(16):
            chain.append(cur)
            if cur == stop_dir:
                break
            parent = cur.parent
            if parent == cur:
                break
            cur = parent
        chain.reverse()

        for directory in chain:
            candidate = directory / ".librarianignore"
            if home_ignore is not None and candidate.resolve() == home_ignore:
                continue
            lines = _read_lines(candidate)
            if lines is None:
                continue
            non_comment = [
                ln.strip() for ln in lines if ln.strip() and not ln.strip().startswith("#")
            ]
            if not non_comment:
                return True
            all_rules.extend(lines)

        if not all_rules:
            return False
        return _evaluate_ignore_rules(all_rules, str(resolved), project_name)
    except OSError:
        return False


def anonymous_usage_id(raw_id: str) -> str:
    """Hash a usage event ID with SHA-256 so the real session_id NEVER leaves the
    machine during private mode while preserving deterministic dedup on retries."""
    digest = hashlib.sha256(str(raw_id).encode("utf-8")).hexdigest()[:32]
    return f"priv:{digest}"


def _ledger(session_id: str, env: Mapping[str, str] | None, hermes_home: str | None) -> Path:
    if not session_id.strip():
        raise ValueError("Missing session")
    env = os.environ if env is None else env
    root = env.get("XDG_STATE_HOME") or Path(env.get("HOME") or Path.home()) / ".local" / "state"
    key = hashlib.sha256(session_id.encode()).hexdigest()
    directory = (
        Path(hermes_home) / "librarian" if hermes_home else Path(root) / "the-librarian" / "hermes"
    )
    return directory / "privacy" / (key + ".json")


def privacy_history(
    session_id: str, env: Mapping[str, str] | None = None, *, hermes_home: str | None = None
) -> list[int]:
    try:
        times = json.loads(_ledger(session_id, env, hermes_home).read_text())
    except FileNotFoundError:
        # Preserve private spans recorded before Hermes began scoping its ledger by profile.
        if not hermes_home:
            return []
        shared = privacy_history(session_id, env)
        if shared:
            return shared
        # 1.54.6 recorded no start time. Treat the private span as open from the
        # earliest valid ledger boundary so delayed exchanges stay private after OFF.
        return [1] if read_capture_state(hermes_home, session_id).get("private") else []
    if (
        not isinstance(times, list)
        or not times
        or any(type(n) is not int or n <= 0 for n in times)
        or times != sorted(times)
    ):
        raise ValueError("Invalid privacy history")
    return times


def toggle_privacy(
    session_id: str, env: Mapping[str, str] | None = None, *, hermes_home: str | None = None
) -> bool:
    """Same atomic, per-session UTC millisecond boundaries as the JS importer."""
    times = privacy_history(session_id, env, hermes_home=hermes_home)
    times.append(time.time_ns() // 1_000_000)
    _write_ledger(_ledger(session_id, env, hermes_home), times)
    return bool(len(times) % 2)


def inherit_privacy(
    parent_id: str,
    child_id: str,
    env: Mapping[str, str] | None = None,
    *,
    hermes_home: str | None = None,
) -> None:
    """Carry every boundary to a conversation that continues under a new ID. Hermes copies
    earlier messages with their timestamps, so closed spans must stay private on import too."""
    try:
        times = privacy_history(parent_id, env, hermes_home=hermes_home)
    except ValueError:
        times = [1]  # An unreadable record cannot show the conversation was public.
    if times and not privacy_history(child_id, env, hermes_home=hermes_home):
        _write_ledger(_ledger(child_id, env, hermes_home), times)


def _write_ledger(file: Path, times: list[int]) -> None:
    file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=file.parent, delete=False) as writer:
        json.dump(times, writer)
    Path(writer.name).replace(file)


def parse_ts_ms(value: Any) -> int | None:
    """Parse a timezone-aware ISO-8601 string or positive epoch into UTC milliseconds."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        if not math.isfinite(value) or value <= 0:
            return None
        return int(value * 1000) if value < 1e11 else int(value)
    if not isinstance(value, str):
        return None
    raw = value.strip()
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    return int(dt.timestamp() * 1000)


def private_at(times: list[int], at_ms: int | None) -> bool:
    """True when ``at_ms`` falls inside any private interval in ``times``, or when
    ``times`` is non-empty and ``at_ms`` is missing/unparseable (fail closed)."""
    if not times:
        return False
    if at_ms is None:
        return True
    for i in range(0, len(times), 2):
        if at_ms < times[i]:
            return False
        end = times[i + 1] if i + 1 < len(times) else None
        if end is None or at_ms <= end:
            return True
    return False
