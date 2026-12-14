"""Tests for per-session v2 capture state persistence and fail-closed legacy checks."""

from __future__ import annotations

import json
import os
import stat
import time
from pathlib import Path

from librarian.capture_state import (
    capture_state_path,
    prune_old_state,
    read_capture_state,
    write_capture_state,
)


def test_missing_and_corrupt_files_read_fresh(tmp_path: Path) -> None:
    home = str(tmp_path)
    fresh = {"seq": 0, "turn_seq": 0, "private": False, "has_public": False}
    assert read_capture_state(home, "sess-new") == fresh

    path = capture_state_path(home, "sess-corrupt")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert read_capture_state(home, "sess-corrupt") == fresh


def test_fail_closed_when_seq_gt_zero_and_private_not_bool(tmp_path: Path) -> None:
    home = str(tmp_path)
    path = capture_state_path(home, "sess-legacy")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"seq": 5}), encoding="utf-8")
    assert read_capture_state(home, "sess-legacy") == {
        "seq": 0,
        "turn_seq": 0,
        "private": False,
        "has_public": False,
    }


def test_atomic_roundtrip_and_0600_permissions(tmp_path: Path) -> None:
    home = str(tmp_path)
    state = {"seq": 3, "turn_seq": 7, "private": True, "has_public": True}
    write_capture_state(home, "sess-ok", state)
    assert read_capture_state(home, "sess-ok") == state

    path = capture_state_path(home, "sess-ok")
    mode = stat.S_IMODE(path.stat().st_mode)
    assert mode == 0o600


def test_path_traversal_is_sanitized(tmp_path: Path) -> None:
    home = str(tmp_path)
    path = capture_state_path(home, "../../etc/passwd")
    assert path.parent == tmp_path / "librarian-plugin" / "capture"
    assert ".." not in path.name


def test_prune_old_state_keeps_fresh_siblings(tmp_path: Path) -> None:
    home = str(tmp_path)
    write_capture_state(
        home, "old-sess", {"seq": 1, "turn_seq": 2, "private": False, "has_public": True}
    )
    write_capture_state(
        home, "live-sess", {"seq": 2, "turn_seq": 4, "private": False, "has_public": True}
    )

    old_path = capture_state_path(home, "old-sess")
    past = time.time() - 10 * 24 * 60 * 60
    os.utime(old_path, (past, past))

    prune_old_state(home, max_age_s=7 * 24 * 60 * 60)
    assert not old_path.exists()
    assert capture_state_path(home, "live-sess").exists()
