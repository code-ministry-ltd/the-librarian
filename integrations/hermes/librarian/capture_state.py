"""Per-session auto-capture state for The Librarian 2.0 Hermes plugin.

Records, PER SESSION (keyed by the Hermes session id):
  - ``seq``      : monotonic delta counter for ``POST /transcript``
  - ``turn_seq`` : monotonic explicit ``turn.seq`` counter for idempotent retries
  - ``private``  : retained only for legacy sessions marked private by 1.54.6

Files are written atomically with ``0o600`` permissions under ``0o700`` parent dirs.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any

_SUBDIR = "capture"
_PLUGIN_DIR = "librarian-plugin"


def capture_dir(hermes_home: str) -> Path:
    return Path(hermes_home) / _PLUGIN_DIR / _SUBDIR


def _safe_segment(session_id: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", str(session_id))
    cleaned = re.sub(r"\.\.+", "_", cleaned)
    cleaned = re.sub(r"^\.+", "_", cleaned)
    cleaned = cleaned[:200]
    return cleaned or "unknown"


def capture_state_path(hermes_home: str, session_id: str) -> Path:
    return capture_dir(hermes_home) / f"{_safe_segment(session_id)}.json"


def _read_state_file(path: Path) -> dict[str, Any]:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def read_capture_state(hermes_home: str, session_id: str) -> dict[str, Any]:
    """Read a session's capture state."""
    parsed = _read_state_file(capture_state_path(hermes_home, session_id))
    seq = parsed.get("seq")
    valid_seq = seq if isinstance(seq, int) and not isinstance(seq, bool) and seq >= 0 else 0
    turn_seq = parsed.get("turn_seq")
    valid_turn_seq = (
        turn_seq
        if isinstance(turn_seq, int) and not isinstance(turn_seq, bool) and turn_seq >= 0
        else 0
    )
    raw_has_public = parsed.get("has_public")
    has_public = raw_has_public if isinstance(raw_has_public, bool) else valid_seq > 0
    state = {
        "seq": valid_seq,
        "turn_seq": valid_turn_seq,
        "has_public": has_public,
    }
    if parsed.get("private") is True:
        state["private"] = True
    return state


def write_capture_state(hermes_home: str, session_id: str, state: dict[str, Any]) -> None:
    """Persist a session's capture state atomically with 0o600 permissions."""
    try:
        target = capture_state_path(hermes_home, session_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            target.parent.chmod(0o700)
        except OSError:
            pass
        tmp = target.with_name(f"{target.name}.tmp-{os.getpid()}")
        data = {
            "seq": int(state.get("seq", 0)),
            "turn_seq": int(state.get("turn_seq", 0)),
            "has_public": bool(state.get("has_public")),
        }
        if state.get("private") is True:
            data["private"] = True
        payload = json.dumps(data).encode("utf-8")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.write(fd, payload)
        finally:
            os.close(fd)
        os.replace(tmp, target)
    except OSError:
        pass


def prune_old_state(hermes_home: str, *, max_age_s: float = 7 * 24 * 60 * 60) -> None:
    """Age-based pruning of stale per-session capture state files."""
    directory = capture_dir(hermes_home)
    try:
        names = list(directory.iterdir())
    except OSError:
        return
    cutoff = time.time() - max_age_s
    for path in names:
        try:
            if path.is_file() and path.stat().st_mtime < cutoff:
                # A legacy capture file may be the only record of a session's privacy.
                if _read_state_file(path).get("private") is not True:
                    path.unlink()
        except OSError:
            pass
