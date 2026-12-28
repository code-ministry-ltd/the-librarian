"""The Librarian 2.0 Hermes Memory Provider (4-verb read-only surface).

Maps the Hermes ``MemoryProvider`` hooks onto The Librarian's 4 read-only MCP
tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`) via
:class:`client.LibrarianClient`, plus client-redacted v2 transcript + token
usage capture via ``sync_turn`` / ``on_session_end``.

Invariants:
- **4 sacred read-only tools**: exact parity with ``CORE_MCP_TOOLS`` in
  ``packages/core/src/mcp-server.ts`` (pinned by ``tests/test_schemas.py``).
  Zero agent write tools.
- **Primer only — zero unsolicited journal injection**: ``system_prompt_block()``
  returns ``GET /primer.md`` (fetched once per session with Bearer auth), verbatim,
  plus a one-paragraph banner only when the org admin has disabled private mode.
- **Privacy beats convenience**: private mode strips prose, tool calls, project
  names, and real session IDs client-side before upload, shipping only anonymous
  SHA-256 ``priv:<32hex>`` token usage with a machine label. A team policy can
  block new private mode; a previously private session pauses instead of
  becoming public. Secrets are redacted client-side and
  ``.librarianignore`` is honoured.
- **Fail-soft**: a Librarian / network / parse error never throws out of a hook
  or blocks a turn.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import urllib.parse
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import UUID

from . import capture as _capture
from . import capture_state as _capture_state
from . import privacy as _privacy
from .client import LibrarianClient, LibrarianClientError

if TYPE_CHECKING:
    _Base = object
else:
    try:  # pragma: no cover - exercised only inside a real Hermes runtime
        from agent.memory_provider import MemoryProvider as _Base
    except ImportError:
        _Base = object

LogFn = Callable[[str, str], None]

_CONFIG_FILENAME = "config.json"
_PROVIDER_NAME = "librarian"
_POLICY_CACHE_FILENAME = "server-policy.json"
_PRUNE_MAX_AGE_S = 7 * 24 * 60 * 60

_QUERY_SESSIONS_SCHEMA_DOC = "\n".join(
    (
        "Execute a single read-only SQLite SELECT (or non-recursive WITH ... SELECT) query "
        "over the Librarian database.",
        "Enforces read-only AST validation, EXPLAIN QUERY PLAN index safety (no unindexed full "
        "scans on `turns`, no Cartesian joins, <=50-byte LIKE), LIMIT 200, 64 KiB output cap, "
        "and an hourly rowsRead budget.",
        "",
        "Available tables:",
        "- sessions(id, member_id, harness, project, machine, started_at, ended_at, last_seq, "
        "last_compaction_seq, turn_count, first_prompt, title, summary, settled_at, source)",
        "- turns(id, session_id, seq, role, ts, text, tool_name, tool_ok) -- indexed on "
        "(session_id, seq) and (ts DESC); filter by session_id, ts, or join turns_fts",
        "- turns_fts(text) -- FTS5 virtual table synced to turns(rowid=turns.id); query with "
        "`WHERE turns_fts MATCH '...'`",
        "- usage_events(id, session_id, member_id, is_private, ts, day, month, harness, "
        "provider, model_raw, model, project, machine, input_uncached, cache_read, "
        "cache_write, output, reasoning, cost_usd)",
        "- usage_daily(day, month, member_id, harness, model, project, machine, call_count, "
        "input_uncached, cache_read, cache_write, output, reasoning, cost_usd_exact)",
        "- mcp_events(id, ts, day, month, member_id, harness, model, tool, mode, ok, "
        "error_code, rows_returned, rows_read, duration_ms, consecutive_search)",
    )
)


@dataclass(frozen=True)
class LibrarianConfig:
    endpoint: str
    token: str
    machine: str | None = None
    timeout_ms: int = 15000
    auto_save: bool = True
    allow_private_mode: bool = True
    share_metadata: bool = False


def config_schema() -> list[dict[str, Any]]:
    """Field descriptors for ``hermes memory setup``."""
    return [
        {
            "key": "endpoint",
            "description": "Librarian 2.0 Streamable HTTP MCP endpoint URL",
            "required": True,
            "secret": False,
        },
        {
            "key": "token",
            "description": "Librarian agent bearer token",
            "secret": True,
            "required": True,
            "env_var": "LIBRARIAN_AGENT_TOKEN",
        },
        {
            "key": "machine",
            "description": "Optional machine label override (defaults to hostname)",
            "required": False,
            "secret": False,
        },
        {
            "key": "share_metadata",
            "description": (
                "Also send the machine label (hostname by default), tool names and outcomes, "
                "and the folder name outside a git repo"
            ),
            "required": False,
            "secret": False,
            "default": False,
        },
        {
            "key": "auto_save",
            "description": "Automatically ship client-redacted turns and usage to POST /transcript",
            "required": False,
            "secret": False,
            "default": True,
        },
        {
            "key": "timeout_ms",
            "description": "Per-call timeout in ms",
            "required": False,
            "secret": False,
            "default": 15000,
        },
    ]


def _config_path(hermes_home: str) -> Path:
    return Path(hermes_home) / _PROVIDER_NAME / _CONFIG_FILENAME


def _legacy_config_path(hermes_home: str) -> Path:
    return Path(hermes_home) / "librarian-plugin" / _CONFIG_FILENAME


def save_config(values: dict[str, Any], hermes_home: str) -> None:
    """Persist non-secret config under hermes_home (0o600). Never writes token."""
    path = _config_path(hermes_home)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.parent.chmod(0o700)
    non_secret = {k: v for k, v in values.items() if k != "token"}
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(non_secret).encode("utf-8"))
    finally:
        os.close(fd)
    path.chmod(0o600)


def _profile_secrets(hermes_home: str, env: Mapping[str, str] | None) -> Mapping[str, str]:
    if env is not None:
        return env
    try:
        from agent.secret_scope import build_profile_secret_scope

        # get_secret also reads the launch environment in a single-profile process.
        return build_profile_secret_scope(Path(hermes_home))
    except Exception:  # noqa: BLE001 - fail closed if the profile's secrets are unavailable
        return {}


def _resolve_cwd() -> str:
    try:
        from agent.runtime_cwd import resolve_agent_cwd
    except ImportError:
        return os.getcwd()
    try:
        cwd = resolve_agent_cwd()
        return str(cwd) if cwd else os.getcwd()
    except Exception:  # noqa: BLE001 - fail-soft
        return os.getcwd()


def _read_raw_config(hermes_home: str) -> dict[str, Any]:
    primary = _config_path(hermes_home)
    used_legacy = not primary.exists()
    path = _legacy_config_path(hermes_home) if used_legacy else primary
    try:
        values = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}
    if not isinstance(values, dict):
        return {}
    if used_legacy and values:
        try:
            save_config(values, hermes_home)
        except OSError:
            pass
    return values


def _validate_endpoint_url(endpoint: str) -> None:
    split = urllib.parse.urlsplit(endpoint)
    if split.scheme not in ("https", "http") or not split.netloc:
        raise ValueError(
            "Librarian MCP endpoint must be an http:// or https:// URL "
            "(e.g. https://librarian.example.com/mcp)"
        )
    if split.username or split.password:
        raise ValueError(
            "Librarian endpoint must not embed credentials; set LIBRARIAN_AGENT_TOKEN instead"
        )


def client_config_path(env: Mapping[str, str] | None = None) -> Path:
    """The Librarian 2.x ``client.json`` written by ``librarian install`` (0600):
    ``LIBRARIAN_CONFIG`` when set, else ``$XDG_CONFIG_HOME/the-librarian/client.json``,
    else ``~/.config/the-librarian/client.json``."""
    source = env if env is not None else os.environ
    explicit = (source.get("LIBRARIAN_CONFIG") or "").strip()
    if explicit:
        return Path(explicit).expanduser().resolve()
    xdg = (source.get("XDG_CONFIG_HOME") or "").strip()
    if xdg:
        base = Path(xdg)
    else:
        home = (source.get("HOME") or source.get("USERPROFILE") or "").strip()
        base = (Path(home) if home else Path.home()) / ".config"
    return base / "the-librarian" / "client.json"


def _read_client_json(env: Mapping[str, str] | None) -> dict[str, Any]:
    """Read the machine-wide capture opt-out without using its account settings."""
    try:
        data = json.loads(client_config_path(env).read_text(encoding="utf-8"))
    except (OSError, ValueError, UnicodeDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _secret_is_false(name: str, secrets: Mapping[str, str]) -> bool:
    value = secrets.get(name)
    return isinstance(value, str) and value.strip().lower() == "false"


def _text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def load_config(
    hermes_home: str | None, env: Mapping[str, str] | None = None
) -> LibrarianConfig | None:
    """Require an explicit endpoint and a secret from the active Hermes profile."""
    if not hermes_home:
        return None
    values = _read_raw_config(hermes_home)
    endpoint = _text(values.get("endpoint"))
    if not endpoint:
        return None
    secrets = _profile_secrets(hermes_home, env)
    token = _text(secrets.get("LIBRARIAN_AGENT_TOKEN"))
    if not token:
        return None
    machine = _text(values.get("machine"))
    timeout = values.get("timeout_ms")
    return LibrarianConfig(
        endpoint=endpoint,
        token=token,
        machine=machine[:120] if machine else None,
        timeout_ms=int(timeout)
        if isinstance(timeout, int) and not isinstance(timeout, bool)
        else 15000,
        auto_save=values.get("auto_save") is not False
        and _read_client_json(env).get("autoSave") is not False
        and not _secret_is_false("LIBRARIAN_AUTO_SAVE", secrets),
        allow_private_mode=not _secret_is_false("LIBRARIAN_ALLOW_PRIVATE_MODE", secrets),
        share_metadata=values.get("share_metadata") is True,
    )


def tool_schemas() -> list[dict[str, Any]]:
    """The 4 sacred read-only v2 MCP tool schemas (exact parity with CORE_MCP_TOOLS)."""
    return [
        {
            "name": "list_sessions",
            "description": (
                "Browse, filter, or count past agent sessions without text search. Returns session "
                "metadata, turn count, token total, title (or opening prompt), and 2-line summary. "
                "Use first when orienting by date/project or resuming a recent session."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "from": {
                        "type": "string",
                        "description": (
                            "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive)."
                        ),
                    },
                    "to": {
                        "type": "string",
                        "description": (
                            "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC, inclusive)."
                        ),
                    },
                    "project": {
                        "type": "string",
                        "description": "Exact project/repository name filter.",
                    },
                    "harness": {
                        "type": "string",
                        "description": (
                            "Agent harness filter (claude, codex, pi, opencode, cordis, "
                            "antigravity, hermes)."
                        ),
                    },
                    "machine": {
                        "type": "string",
                        "description": "Machine hostname/label filter.",
                    },
                    "member_id": {
                        "type": "string",
                        "description": "Optional team member ID filter (Teams shelves).",
                    },
                    "sort": {
                        "type": "string",
                        "enum": ["newest", "oldest"],
                        "description": "Sort order by started_at (default 'newest').",
                    },
                    "count_only": {
                        "type": "boolean",
                        "description": "If true, return only total_count without session rows.",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 100,
                        "description": "Maximum sessions to return (default 15, max 100).",
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Pagination offset (default 0).",
                    },
                },
                "additionalProperties": False,
            },
        },
        {
            "name": "search_sessions",
            "description": (
                "Search across verbatim conversation turns, failure-aware tool-call breadcrumbs, "
                "and session titles/summaries using FTS5 (default) or exact literal substring "
                "matching (mode: 'exact'). Returns snippets, total_matches, and optional "
                "surrounding context turns."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": (
                            "Search query (FTS5 syntax in mode 'fts'; literal substring in "
                            "mode 'exact')."
                        ),
                    },
                    "scope": {
                        "type": "string",
                        "enum": ["all", "turns", "tools", "documents"],
                        "description": (
                            "Search everything ('all', default), "
                            "conversation turns ('turns'), tool calls ('tools'), "
                            "or imported documents ('documents')."
                        ),
                    },
                    "mode": {
                        "type": "string",
                        "enum": ["fts", "exact"],
                        "description": (
                            "Search engine mode: 'fts' (BM25-ranked FTS5, default) or 'exact' "
                            "(case-sensitive literal substring via instr())."
                        ),
                    },
                    "session_id": {
                        "type": "string",
                        "description": "Restrict search to a single session ID.",
                    },
                    "from": {
                        "type": "string",
                        "description": "Start date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
                    },
                    "to": {
                        "type": "string",
                        "description": "End date/timestamp filter (YYYY-MM-DD or ISO-8601 UTC).",
                    },
                    "project": {
                        "type": "string",
                        "description": "Exact project/repository name filter.",
                    },
                    "harness": {"type": "string", "description": "Agent harness filter."},
                    "machine": {
                        "type": "string",
                        "description": "Machine hostname/label filter.",
                    },
                    "member_id": {
                        "type": "string",
                        "description": "Optional team member ID filter.",
                    },
                    "tool_ok": {
                        "type": "boolean",
                        "description": (
                            "Filter tool turns by outcome (false = failed tool calls with "
                            "error/stderr tail; true = succeeded)."
                        ),
                    },
                    "context_turns": {
                        "type": "integer",
                        "minimum": 0,
                        "maximum": 3,
                        "description": (
                            "Number of surrounding turns before and after each match to include "
                            "(default 1, range 0..3)."
                        ),
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 50,
                        "description": "Maximum matches to return (default 15, max 50).",
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Pagination offset (default 0).",
                    },
                },
                "required": ["query"],
                "additionalProperties": False,
            },
        },
        {
            "name": "read_session",
            "description": (
                "Read verbatim turn windows from up to 5 sessions in a single batched call, OR "
                "continue a session from another harness with mode: 'resume' (returns opening 1-2 "
                "user prompts plus everything since last compaction, or the trailing ~25 KB if "
                "uncompacted)."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "reads": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 5,
                        "description": "Batch of 1 to 5 session read requests.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "session_id": {
                                    "type": "string",
                                    "description": "Target session ID.",
                                },
                                "mode": {
                                    "type": "string",
                                    "enum": ["window", "resume"],
                                    "description": (
                                        "'window' (default) reads a seq range; 'resume' returns "
                                        "opening 1-2 user prompts + post-compaction or trailing "
                                        "~25 KB."
                                    ),
                                },
                                "from_seq": {
                                    "type": "integer",
                                    "minimum": 1,
                                    "description": (
                                        "Start turn sequence (inclusive, mode 'window')."
                                    ),
                                },
                                "to_seq": {
                                    "type": "integer",
                                    "minimum": 1,
                                    "description": "End turn sequence (inclusive, mode 'window').",
                                },
                                "around_seq": {
                                    "type": "integer",
                                    "minimum": 1,
                                    "description": (
                                        "Center turn sequence for window read (mode 'window')."
                                    ),
                                },
                                "window": {
                                    "type": "integer",
                                    "minimum": 0,
                                    "maximum": 40,
                                    "description": (
                                        "Turns before and after around_seq (default 6, max 40)."
                                    ),
                                },
                                "max_chars": {
                                    "type": "integer",
                                    "minimum": 500,
                                    "maximum": 60000,
                                    "description": (
                                        "Character budget for this read (default 25000, max 60000)."
                                    ),
                                },
                            },
                            "required": ["session_id"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["reads"],
                "additionalProperties": False,
            },
        },
        {
            "name": "query_sessions",
            "description": _QUERY_SESSIONS_SCHEMA_DOC,
            "parameters": {
                "type": "object",
                "properties": {
                    "sql": {
                        "type": "string",
                        "description": (
                            "Single read-only SQLite SELECT (or non-recursive WITH ... SELECT) "
                            "query."
                        ),
                    },
                },
                "required": ["sql"],
                "additionalProperties": False,
            },
        },
    ]


TOOL_NAMES: frozenset[str] = frozenset(schema["name"] for schema in tool_schemas())


def _error_result(kind: str, message: str) -> str:
    return json.dumps({"ok": False, "error": {"kind": kind, "message": message}})


def _exchange_timestamps(
    *,
    raw_ts: Any,
    has_explicit_ts: bool,
    messages: Any,
    tool_calls: Any,
    usage_raw: Any,
) -> list[Any]:
    """Collect any timestamps explicitly attached to this exchange."""
    found: list[Any] = []
    if has_explicit_ts:
        found.append(raw_ts)
    if isinstance(messages, list):
        start = next(
            (
                i
                for i in reversed(range(len(messages)))
                if isinstance(messages[i], dict) and messages[i].get("role") == "user"
            ),
            None,
        )
        if start is not None:
            for item in messages[start:]:
                if isinstance(item, dict):
                    for key in ("ts", "timestamp"):
                        if key in item and item[key] is not None:
                            found.append(item[key])
    if isinstance(tool_calls, list):
        for item in tool_calls:
            if isinstance(item, dict):
                for key in ("ts", "timestamp"):
                    if key in item and item[key] is not None:
                        found.append(item[key])
    if usage_raw is not None:
        entries = usage_raw if isinstance(usage_raw, list) else [usage_raw]
        for item in entries:
            if isinstance(item, dict):
                for key in ("ts", "timestamp"):
                    if key in item and item[key] is not None:
                        found.append(item[key])
                inner = item.get("usage")
                if isinstance(inner, dict):
                    for key in ("ts", "timestamp"):
                        if key in inner and inner[key] is not None:
                            found.append(inner[key])
    return found


class LibrarianProvider(_Base):
    """Hermes Memory Provider backed by The Librarian 2.0 (4-verb read-only surface)."""

    def __init__(
        self,
        *,
        client: LibrarianClient | None = None,
        config: LibrarianConfig | None = None,
        logger: LogFn | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self._client = client
        self._client_injected = client is not None
        self._config = config
        self._config_injected = config is not None
        self._log: LogFn = logger or (lambda _level, _msg: None)
        self._env: Mapping[str, str] | None = env
        self._primer: str | None = None
        self._session_id: str | None = None
        self._hermes_home: str | None = None
        self._server_allow_private_mode: bool | None = None
        self._org_name: str | None = None
        self._turn_lock = threading.Lock()
        self._pending_turns: deque[tuple[str, str, int]] = deque(maxlen=64)
        self._uninherited: dict[str, str] = {}  # child session ID -> parent session ID

    @property
    def name(self) -> str:
        return _PROVIDER_NAME

    def is_available(self) -> bool:
        if self._config_injected:
            return True
        return load_config(self._resolve_hermes_home(), self._env) is not None

    def unavailable_reason(self) -> str:
        if self.is_available():
            return ""
        hermes_home = self._resolve_hermes_home()
        raw = _read_raw_config(hermes_home) if hermes_home else {}
        has_endpoint = _text(raw.get("endpoint")) is not None
        secrets = _profile_secrets(hermes_home, self._env) if hermes_home else {}
        has_token = _text(secrets.get("LIBRARIAN_AGENT_TOKEN")) is not None
        if not has_endpoint and not has_token:
            return (
                "Configure this Hermes profile's Librarian /mcp endpoint and token with "
                "`hermes memory setup` (or in the Hermes dashboard)."
            )
        if not has_endpoint:
            return (
                "Configure your Librarian /mcp endpoint "
                "(run `hermes memory setup` or edit provider settings)."
            )
        return "Set the Librarian agent token with `hermes memory setup`."

    def get_config_schema(self) -> list[dict[str, Any]]:
        return config_schema()

    def save_config(self, values: dict[str, Any], hermes_home: str) -> None:
        save_config(values, hermes_home)

    def read_config_fields(self, hermes_home: str) -> dict[str, Any]:
        raw = _read_raw_config(hermes_home)
        values: dict[str, Any] = {}
        for key in ("endpoint", "machine", "share_metadata", "timeout_ms", "auto_save"):
            if key in raw and raw[key] is not None:
                values[key] = raw[key]
        return {"values": values, "placeholders": {}}

    def write_config_fields(self, values: dict[str, Any], hermes_home: str) -> None:
        merged = _read_raw_config(hermes_home)
        if "endpoint" in values:
            endpoint = values["endpoint"]
            if endpoint is None:
                merged.pop("endpoint", None)
            else:
                if not isinstance(endpoint, str):
                    raise ValueError("Librarian MCP endpoint must be a string URL")
                cleaned = endpoint.strip()
                _validate_endpoint_url(cleaned)
                merged["endpoint"] = cleaned
        if "machine" in values:
            val = values["machine"]
            if val is None or (isinstance(val, str) and not val.strip()):
                merged.pop("machine", None)
            else:
                merged["machine"] = str(val).strip()
        for key in ("auto_save", "share_metadata"):
            if key not in values:
                continue
            val = values[key]
            if val is None:
                merged.pop(key, None)
            else:
                if not isinstance(val, bool):
                    raise ValueError(f"{key} must be a boolean")
                merged[key] = val
        if "timeout_ms" in values:
            timeout = values["timeout_ms"]
            if timeout is None:
                merged.pop("timeout_ms", None)
            else:
                if isinstance(timeout, bool) or not isinstance(timeout, (int, float)):
                    raise ValueError("timeout_ms must be a positive integer (milliseconds)")
                timeout_int = int(timeout)
                if timeout_int <= 0:
                    raise ValueError("timeout_ms must be greater than 0")
                merged["timeout_ms"] = timeout_int
        save_config(merged, hermes_home)

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        hermes_home = kwargs.get("hermes_home")
        self._session_id = session_id or None
        self._hermes_home = hermes_home if isinstance(hermes_home, str) and hermes_home else None
        self._primer = None
        self._server_allow_private_mode = None
        self._org_name = None
        if not self._config_injected:
            self._config = load_config(self._hermes_home, self._env)
        if not self._client_injected:
            self._client = None
            if self._config is not None:
                try:
                    self._client = LibrarianClient(
                        self._config.endpoint,
                        self._config.token,
                        timeout_ms=self._config.timeout_ms,
                    )
                except ValueError as err:
                    self._log("error", f"librarian: invalid endpoint in config: {err}")
        if self._hermes_home:
            _capture_state.prune_old_state(self._hermes_home, max_age_s=_PRUNE_MAX_AGE_S)
        with self._turn_lock:
            self._pending_turns.clear()

    def on_turn_start(self, turn_number: int, message: str, **kwargs: Any) -> None:
        """Record when a turn starts on the main thread so a delayed background sync_turn
        callback can still be classified against the session's privacy ledger."""
        del turn_number, kwargs
        conv_id = self._session_id or ""
        text = message.strip() if isinstance(message, str) else ""
        if not conv_id or not text:
            return
        started_ms = time.time_ns() // 1_000_000
        with self._turn_lock:
            self._pending_turns.append((conv_id, text, started_ms))

    def on_session_switch(
        self, new_session_id: str, *, parent_session_id: str = "", reason: str = "", **kwargs: Any
    ) -> None:
        del kwargs
        # Only these continue the parent conversation; /new and /resume move to another one.
        if new_session_id and parent_session_id and reason in ("branch", "compression"):
            self._uninherited[new_session_id] = parent_session_id
            self._carry_privacy(new_session_id)
        if new_session_id:
            self._session_id = new_session_id
        with self._turn_lock:
            self._pending_turns.clear()

    def _carry_privacy(self, session_id: str) -> bool:
        """Copy the parent's privacy if it is still owed. False means capture must wait."""
        parent_id = self._uninherited.get(session_id)
        if parent_id is None:
            return True
        home = self._hermes_home or self._resolve_hermes_home()
        if not home:
            return False
        try:
            _privacy.inherit_privacy(parent_id, session_id, self._env, hermes_home=home)
        except Exception:  # noqa: BLE001 - fail-soft
            self._log("warn", "librarian: could not carry privacy over; capture is paused")
            return False
        self._uninherited.pop(session_id, None)
        return True

    def shutdown(self) -> None:
        self._client = None
        self._primer = None
        self._session_id = None
        self._hermes_home = None
        self._server_allow_private_mode = None
        self._org_name = None
        with self._turn_lock:
            self._pending_turns.clear()

    def system_prompt_block(self) -> str:
        """Return ``GET /primer.md`` verbatim (zero unsolicited journal injection), plus the
        private-mode banner only when the account's org admin has disabled private mode."""
        if self._client is None:
            return ""
        allowed = self._allow_private_mode()
        source = "org" if self._server_allow_private_mode is False else "local"
        banner = _privacy.private_mode_banner(allowed, self._org_name, source)
        if self._primer is None:
            try:
                self._primer = self._client.fetch_primer()
            except LibrarianClientError as err:
                self._log("warn", f"librarian: primer fetch failed: {err}")
                # The policy banner still applies (it comes from the cached shelf policy).
                return banner
        return f"{self._primer.rstrip()}\n\n{banner}" if banner else self._primer

    def _auto_save_enabled(self) -> bool:
        return self._config is None or self._config.auto_save

    def _policy_cache_path(self) -> Path | None:
        if not self._hermes_home:
            return None
        return Path(self._hermes_home) / _PROVIDER_NAME / _POLICY_CACHE_FILENAME

    def _read_cached_policy(self) -> None:
        path = self._policy_cache_path()
        if path is None:
            return
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if isinstance(data, dict):
            self._server_allow_private_mode = data.get("allow_private_mode") is not False
            org = data.get("org_name")
            self._org_name = org if isinstance(org, str) and org else None

    def _write_cached_policy(self) -> None:
        path = self._policy_cache_path()
        if path is None:
            return
        try:
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = path.with_name(f"{path.name}.tmp-{os.getpid()}")
            payload = {
                "allow_private_mode": self._server_allow_private_mode is not False,
                "org_name": self._org_name,
            }
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
            os.replace(tmp, path)
        except OSError:
            pass  # fail-soft

    def _load_shelf_policy(self) -> None:
        """Read the account's shelf policy once per session (fail-soft). A fresh answer is
        cached under hermes_home; when the server is unreachable the last cached policy
        stands, so an org member who starts offline cannot turn private mode on."""
        if self._server_allow_private_mode is not None or self._client is None:
            return
        fetch = getattr(self._client, "fetch_shelf_policy", None)
        info: Any = None
        if callable(fetch):
            try:
                info = fetch()
            except Exception as err:  # noqa: BLE001 - fail-soft
                self._log("warn", f"librarian: shelf policy fetch failed (fail-soft): {err}")
        if isinstance(info, dict) and info.get("reachable"):
            self._server_allow_private_mode = info.get("allow_private_mode") is not False
            org = info.get("org_name")
            self._org_name = org if isinstance(org, str) and org else None
            self._write_cached_policy()
        else:
            self._read_cached_policy()

    def _allow_private_mode(self) -> bool:
        # Read (and cache) the shelf policy first, so the org's ban is reported as the org's
        # even when the local override is also set (org wins over local, as in the JS helpers).
        self._load_shelf_policy()
        if self._server_allow_private_mode is False:
            return False
        return self._config is None or self._config.allow_private_mode

    def toggle_session_privacy(self, session_id: str) -> str:
        home = self._hermes_home if self._config_injected else self._resolve_hermes_home()
        if not home:
            return "The Librarian could not identify this Hermes profile. Privacy was not changed."
        if not self._config or home != self._hermes_home:
            self.initialize(session_id, hermes_home=home)
        if not self._config:
            return "Set up The Librarian for this Hermes profile with `hermes memory setup`."
        if not self._carry_privacy(session_id):
            return "The Librarian could not save this conversation's privacy. Capture is paused."
        history = _privacy.privacy_history(session_id, self._env, hermes_home=home)
        if len(history) % 2 == 0 and not self._allow_private_mode():
            return _privacy.private_mode_refusal(
                "org" if self._server_allow_private_mode is False else "local"
            )
        active = _privacy.toggle_privacy(session_id, self._env, hermes_home=home)
        return "The Librarian — Privacy is now " + ("ON." if active else "OFF.")

    def sync_turn(
        self,
        user_content: str,
        assistant_content: str,
        *,
        session_id: str = "",
        **kwargs: Any,
    ) -> None:
        """Ship the completed turn (+ optional tool_calls/usage) to ``POST /transcript``.
        Fail-soft: never raises out of the hook."""
        try:
            has_explicit_ts = "ts" in kwargs and kwargs["ts"] is not None
            raw_ts = kwargs.get("ts")
            self._capture_turn(
                user_content,
                assistant_content,
                session_id,
                ended=False,
                messages=kwargs.get("messages"),
                tool_calls=kwargs.get("tool_calls"),
                usage_raw=kwargs.get("usage"),
                ts=raw_ts if isinstance(raw_ts, str) else None,
                raw_ts=raw_ts,
                has_explicit_ts=has_explicit_ts,
            )
        except Exception:  # noqa: BLE001 - fail-soft
            self._log("warn", "librarian: sync_turn capture failed")

    def on_session_end(self, messages: list[dict[str, Any]] | None = None) -> None:
        """Ship ``ended: true`` when the session had prior public capture and is not private."""
        del messages
        try:
            self._capture_turn("", "", session_id="", ended=True)
        except Exception as err:  # noqa: BLE001 - fail-soft
            self._log("warn", f"librarian: on_session_end capture failed (fail-soft): {err}")

    def _consume_pending_turn_ms(self, conv_id: str, user_text: str) -> list[int]:
        if not conv_id or not user_text:
            return []
        with self._turn_lock:
            matches = [
                (idx, ts_ms)
                for idx, (sid, msg, ts_ms) in enumerate(self._pending_turns)
                if sid == conv_id and msg == user_text
            ]
            if not matches:
                return []
            del self._pending_turns[matches[0][0]]
            return [ts_ms for _, ts_ms in matches]

    def _is_exchange_private(
        self,
        history: list[int],
        *,
        conv_id: str,
        user_text: str,
        raw_ts: Any,
        has_explicit_ts: bool,
        messages: Any,
        tool_calls: Any,
        usage_raw: Any,
    ) -> bool:
        pending_ms = self._consume_pending_turn_ms(conv_id, user_text)
        if not history:
            return False
        explicit = _exchange_timestamps(
            raw_ts=raw_ts,
            has_explicit_ts=has_explicit_ts,
            messages=messages,
            tool_calls=tool_calls,
            usage_raw=usage_raw,
        )
        if explicit:
            return any(_privacy.private_at(history, _privacy.parse_ts_ms(val)) for val in explicit)
        if not pending_ms:
            return True  # Cannot establish an undated exchange occurred outside private spans.
        return any(_privacy.private_at(history, ts_ms) for ts_ms in pending_ms)

    def _capture_turn(
        self,
        user_content: str,
        assistant_content: str,
        session_id: str,
        *,
        ended: bool,
        messages: Any = None,
        tool_calls: Any = None,
        usage_raw: Any = None,
        ts: str | None = None,
        raw_ts: Any = None,
        has_explicit_ts: bool = False,
    ) -> None:
        if not self._auto_save_enabled() or self._client is None:
            return
        conv_id = session_id or self._session_id or ""
        if not conv_id:
            return
        home = self._hermes_home or self._resolve_hermes_home()
        if not home:
            return

        cwd = _resolve_cwd()
        if _privacy.is_project_ignored(cwd, self._env):
            return
        if not self._carry_privacy(conv_id):
            return

        prior = _capture_state.read_capture_state(home, conv_id)
        prior_seq = int(prior.get("seq", 0))
        prior_turn_seq = int(prior.get("turn_seq", 0))
        prior_has_public = bool(prior.get("has_public"))

        allow_private = self._allow_private_mode()
        share = bool(self._config and self._config.share_metadata)
        next_seq = prior_seq + 1

        turns = (
            _capture.message_turns(messages, ts)
            if isinstance(messages, list) and messages
            else _capture.turn_pair_to_turns(
                user_content,
                assistant_content,
                ts=ts,
                tool_calls=tool_calls if isinstance(tool_calls, list) else None,
            )
        )
        if not share:
            turns = [t for t in turns if t.get("role") != "tool"]
        history = _privacy.privacy_history(conv_id, self._env, hermes_home=home)
        if ended and not turns and usage_raw is None:
            active = bool(len(history) % 2)
        else:
            user_text = next(
                (
                    t["text"]
                    for t in turns
                    if t.get("role") == "user" and isinstance(t.get("text"), str)
                ),
                user_content.strip() if isinstance(user_content, str) else "",
            )
            active = self._is_exchange_private(
                history,
                conv_id=conv_id,
                user_text=user_text,
                raw_ts=raw_ts,
                has_explicit_ts=has_explicit_ts,
                messages=messages,
                tool_calls=tool_calls,
                usage_raw=usage_raw,
            )
        if active and not allow_private:
            return  # Policy can refuse a new private span, but must not publish an existing one.
        usage_events = _capture.extract_usage_events(
            usage_raw, conv_id=conv_id, seq=next_seq, ts=ts
        )
        filtered = _capture.filter_private_exchange(
            turns,
            start_private=active,
            allow_private_mode=allow_private,
            start_turn_seq=prior_turn_seq,
            usage=usage_events,
        )
        end_private = bool(filtered["end_private"])
        end_turn_seq = int(filtered["end_turn_seq"])

        # Do not ship `ended: true` while inside a private span (or on never-public sessions).
        emit_ended = ended and not (allow_private and end_private)
        # Without the profile's opt-in, send only what 1.54.6 sent: no machine label,
        # no tool breadcrumbs, and a project only inside a git repo.
        project = _privacy.derive_project(cwd, git_only=not share)
        machine = (
            _privacy.derive_machine(override=self._config.machine if self._config else None)
            if share
            else None
        )

        try:
            canonical = str(UUID(conv_id)).lower() == conv_id.lower()
        except ValueError:
            canonical = False
        prefix = (
            "hermes:" + (re.sub(r"[^a-zA-Z0-9._-]", "_", machine) or "unknown") + ":"
            if machine
            else "hermes:"
        )
        deltas = _capture.build_v2_deltas(
            conv_id=conv_id if canonical else f"{prefix}{conv_id}"[:180],
            seq=next_seq,
            public_turns=filtered["public_turns"],
            public_usage=filtered["public_usage"],
            private_usage=filtered["private_usage"],
            ended=emit_ended,
            has_prior_public=prior_has_public,
            project=project,
            machine=machine,
        )
        payloads = [p for p in (deltas["public_payload"], deltas["private_usage_payload"]) if p]

        if not payloads:
            return

        for payload in payloads:
            try:
                ack = self._client.post_transcript(payload)
            except LibrarianClientError as err:
                self._log("warn", f"librarian: transcript ship failed (will retry): {err}")
                return
            if not ack.get("ok"):
                return

        # Advance state ONLY after every payload in this exchange succeeded.
        has_public = prior_has_public or (deltas["public_payload"] is not None)
        _capture_state.write_capture_state(
            home,
            conv_id,
            {
                **prior,
                "seq": next_seq,
                "turn_seq": end_turn_seq,
                "has_public": has_public,
            },
        )

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return tool_schemas()

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **kwargs: Any) -> str:
        del kwargs
        if tool_name not in TOOL_NAMES:
            return _error_result("unknown_tool", f"Unknown Librarian tool: {tool_name}")
        if not isinstance(args, dict):
            return _error_result("bad_args", f"{tool_name} expects an object of arguments")
        if self._client is None:
            return _error_result(
                "unconfigured", "The Librarian provider is not configured; call skipped"
            )
        try:
            text = self._client.call_tool(tool_name, dict(args))
        except LibrarianClientError as err:
            self._log("warn", f"librarian: {tool_name} failed: {err}")
            return _error_result(err.kind, str(err))
        return json.dumps({"ok": True, "result": text})

    def _resolve_hermes_home(self) -> str | None:
        if self._env is None:
            try:
                from hermes_constants import get_hermes_home

                resolved = get_hermes_home()
                return str(resolved) if resolved else None
            except Exception:  # noqa: BLE001 - without a profile, keep the provider inert
                return None
        home = self._env.get("HERMES_HOME")
        if home:
            return home
        user_home = self._env.get("HOME")
        return str(Path(user_home) / ".hermes") if user_home else None
