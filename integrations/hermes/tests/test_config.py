"""Tests for Hermes v2 provider config persistence, dashboard schema, and validation."""

from __future__ import annotations

import json
import stat
from pathlib import Path

import pytest

from librarian.provider import (
    LibrarianConfig,
    LibrarianProvider,
    config_schema,
    load_config,
    save_config,
)
from tests._helpers import ENDPOINT, TOKEN


def test_config_schema_omits_v1_journal_and_handoff_keys() -> None:
    keys = [field["key"] for field in config_schema()]
    assert keys == ["endpoint", "token", "machine", "auto_save", "timeout_ms"]
    assert "journal" not in keys
    assert "project_key" not in keys


def test_save_and_load_config_never_persists_token(tmp_path: Path) -> None:
    home = str(tmp_path)
    save_config(
        {
            "endpoint": ENDPOINT,
            "token": TOKEN,
            "machine": "hermes-box",
            "auto_save": True,
            "timeout_ms": 8000,
        },
        home,
    )
    cfg_file = tmp_path / "librarian" / "config.json"
    assert stat.S_IMODE(cfg_file.stat().st_mode) == 0o600
    raw = json.loads(cfg_file.read_text(encoding="utf-8"))
    assert "token" not in raw
    assert raw["machine"] == "hermes-box"

    # Without env token -> unconfigured.
    assert load_config(home, env={}) is None

    loaded = load_config(home, env={"LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert loaded == LibrarianConfig(
        endpoint=ENDPOINT,
        token=TOKEN,
        machine="hermes-box",
        timeout_ms=8000,
        auto_save=True,
    )


def test_legacy_config_migrates_to_canonical_path(tmp_path: Path) -> None:
    home = str(tmp_path)
    legacy = tmp_path / "librarian-plugin" / "config.json"
    legacy.parent.mkdir(parents=True, exist_ok=True)
    legacy.write_text(json.dumps({"endpoint": ENDPOINT}), encoding="utf-8")

    loaded = load_config(home, env={"LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert loaded is not None
    assert loaded.endpoint == ENDPOINT
    assert (tmp_path / "librarian" / "config.json").exists()


def test_read_and_write_config_fields_validates_inputs(tmp_path: Path) -> None:
    home = str(tmp_path)
    provider = LibrarianProvider(env={"LIBRARIAN_AGENT_TOKEN": TOKEN})

    provider.write_config_fields(
        {"endpoint": ENDPOINT, "machine": "laptop-1", "auto_save": False, "timeout_ms": 4000},
        home,
    )
    read = provider.read_config_fields(home)
    assert read["values"] == {
        "endpoint": ENDPOINT,
        "machine": "laptop-1",
        "auto_save": False,
        "timeout_ms": 4000,
    }

    with pytest.raises(ValueError, match="http"):
        provider.write_config_fields({"endpoint": "ftp://bad"}, home)
    with pytest.raises(ValueError, match="credentials"):
        provider.write_config_fields({"endpoint": "https://u:p@example.com/mcp"}, home)
    with pytest.raises(ValueError, match="boolean"):
        provider.write_config_fields({"auto_save": "yes"}, home)
    with pytest.raises(ValueError, match="positive integer"):
        provider.write_config_fields({"timeout_ms": True}, home)
    with pytest.raises(ValueError, match="greater than 0"):
        provider.write_config_fields({"timeout_ms": 0}, home)
