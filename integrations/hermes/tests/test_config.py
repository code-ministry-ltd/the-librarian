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


def test_client_json_wins_and_1x_variables_are_ignored(tmp_path: Path) -> None:
    """``librarian install`` writes client.json; Hermes reads it ahead of its own settings,
    and never reads the LIBRARIAN_MCP_URL / LIBRARIAN_MACHINE that Librarian 1.x exports."""
    hermes_home = tmp_path / "hermes"
    save_config(
        {"endpoint": "https://hermes-setup.example/mcp", "timeout_ms": 9000}, str(hermes_home)
    )
    client = tmp_path / "client.json"
    client.write_text(
        json.dumps(
            {
                "mcpUrl": "https://two-x.example/mcp",
                "token": TOKEN,
                "machine": "studio",
                "autoSave": False,
                "allowPrivateMode": False,
            }
        ),
        encoding="utf-8",
    )
    env = {
        "LIBRARIAN_CONFIG": str(client),
        "LIBRARIAN_MCP_URL": "https://one-x.example/mcp",
        "LIBRARIAN_AGENT_TOKEN": "one-x-token",
        "LIBRARIAN_MACHINE": "one-x-label",
    }
    loaded = load_config(str(hermes_home), env=env)
    assert loaded is not None
    assert loaded.endpoint == "https://two-x.example/mcp"
    assert loaded.token == TOKEN
    assert loaded.machine == "studio"
    assert loaded.timeout_ms == 9000
    assert loaded.auto_save is False
    assert loaded.allow_private_mode is False

    # Without client.json, the provider's own Hermes settings (hermes memory setup) apply.
    fallback = load_config(str(hermes_home), env={"LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert fallback is not None
    assert fallback.endpoint == "https://hermes-setup.example/mcp"


def test_hermes_own_switches_still_apply_with_client_json(tmp_path: Path) -> None:
    """Turning off Auto-Capture Turns in Hermes stops capture even when client.json says on,
    and a machine label set in Hermes wins over client.json's."""
    hermes_home = tmp_path / "hermes"
    save_config({"auto_save": False, "machine": "hermes-label"}, str(hermes_home))
    client = tmp_path / "client.json"
    client.write_text(
        json.dumps({"mcpUrl": "https://two-x.example/mcp", "token": TOKEN, "machine": "studio"}),
        encoding="utf-8",
    )
    loaded = load_config(str(hermes_home), env={"LIBRARIAN_CONFIG": str(client)})
    assert loaded is not None
    assert loaded.auto_save is False
    assert loaded.machine == "hermes-label"
