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


def _client_json(tmp_path: Path, **settings: object) -> Path:
    client = tmp_path / "client.json"
    client.write_text(json.dumps(settings), encoding="utf-8")
    return client


def test_hermes_memory_setup_wins_over_client_json(tmp_path: Path) -> None:
    """People who install from the Hermes plugin store use `hermes memory setup`; when it holds
    an endpoint and a token, those are used even if `librarian install` wrote client.json."""
    hermes_home = tmp_path / "hermes"
    save_config(
        {"endpoint": "https://hermes-setup.example/mcp", "timeout_ms": 9000}, str(hermes_home)
    )
    client = _client_json(tmp_path, mcpUrl="https://client-json.example/mcp", token="other")
    loaded = load_config(
        str(hermes_home), env={"LIBRARIAN_CONFIG": str(client), "LIBRARIAN_AGENT_TOKEN": TOKEN}
    )
    assert loaded is not None
    assert loaded.endpoint == "https://hermes-setup.example/mcp"
    assert loaded.token == TOKEN
    assert loaded.timeout_ms == 9000


def test_client_json_fills_in_when_hermes_setup_is_incomplete(tmp_path: Path) -> None:
    """Without both a Hermes endpoint and token, client.json supplies the server and token,
    and LIBRARIAN_MCP_URL / LIBRARIAN_MACHINE (exported by Librarian 1.x) are never read."""
    hermes_home = tmp_path / "hermes"
    save_config({"endpoint": "https://hermes-setup.example/mcp"}, str(hermes_home))
    client = _client_json(
        tmp_path, mcpUrl=" https://two-x.example/mcp ", token=TOKEN, machine="studio"
    )
    env = {
        "LIBRARIAN_CONFIG": str(client),
        "LIBRARIAN_MCP_URL": "https://one-x.example/mcp",
        "LIBRARIAN_MACHINE": "one-x-label",
    }
    loaded = load_config(str(hermes_home), env=env)
    assert loaded is not None
    assert loaded.endpoint == "https://two-x.example/mcp"
    assert loaded.token == TOKEN
    assert loaded.machine == "studio"
    # No Hermes home at all: client.json alone is enough.
    assert load_config(None, env=env) is not None
    # Neither source complete: not configured.
    assert load_config(str(hermes_home), env={"LIBRARIAN_CONFIG": str(tmp_path / "none")}) is None


def test_any_opt_out_wins_whichever_source_supplies_the_server(tmp_path: Path) -> None:
    """Hermes's Auto-Capture Turns off, or client.json's autoSave / allowPrivateMode false,
    applies in both directions; a machine label set in Hermes wins."""
    hermes_home = tmp_path / "hermes"
    save_config(
        {"endpoint": "https://hermes-setup.example/mcp", "machine": "hermes-label"},
        str(hermes_home),
    )
    client = _client_json(
        tmp_path,
        mcpUrl="https://two-x.example/mcp",
        token=TOKEN,
        machine="studio",
        autoSave=False,
        allowPrivateMode=False,
    )
    loaded = load_config(
        str(hermes_home), env={"LIBRARIAN_CONFIG": str(client), "LIBRARIAN_AGENT_TOKEN": TOKEN}
    )
    assert loaded is not None
    assert loaded.endpoint == "https://hermes-setup.example/mcp"
    assert loaded.auto_save is False
    assert loaded.allow_private_mode is False
    assert loaded.machine == "hermes-label"

    save_config({"auto_save": False}, str(hermes_home))
    on = _client_json(tmp_path, mcpUrl="https://two-x.example/mcp", token=TOKEN)
    from_client = load_config(str(hermes_home), env={"LIBRARIAN_CONFIG": str(on)})
    assert from_client is not None
    assert from_client.auto_save is False


def test_hermes_store_opt_outs_still_apply(tmp_path: Path) -> None:
    """LIBRARIAN_AUTO_SAVE=false / LIBRARIAN_ALLOW_PRIVATE_MODE=false in Hermes's secret store
    (its .env, as the 1.x docs advised) still turn capture and private mode off; they never
    turn anything on."""
    hermes_home = tmp_path / "hermes"
    save_config({"endpoint": "https://hermes-setup.example/mcp"}, str(hermes_home))
    off = load_config(
        str(hermes_home),
        env={
            "LIBRARIAN_AGENT_TOKEN": TOKEN,
            "LIBRARIAN_AUTO_SAVE": " False ",
            "LIBRARIAN_ALLOW_PRIVATE_MODE": "false",
        },
    )
    assert off is not None
    assert off.auto_save is False
    assert off.allow_private_mode is False

    client = _client_json(tmp_path, mcpUrl="https://two-x.example/mcp", token=TOKEN, autoSave=False)
    still_off = load_config(
        str(hermes_home),
        env={
            "LIBRARIAN_CONFIG": str(client),
            "LIBRARIAN_AGENT_TOKEN": TOKEN,
            "LIBRARIAN_AUTO_SAVE": "true",
        },
    )
    assert still_off is not None
    assert still_off.auto_save is False


def test_sources_are_never_mixed(tmp_path: Path) -> None:
    """A Hermes token without a Hermes endpoint uses client.json's URL *and* token; Hermes
    settings alone work without client.json."""
    hermes_home = tmp_path / "hermes"
    hermes_home.mkdir()
    client = _client_json(tmp_path, mcpUrl="https://two-x.example/mcp", token="from-client-json")
    loaded = load_config(
        str(hermes_home), env={"LIBRARIAN_CONFIG": str(client), "LIBRARIAN_AGENT_TOKEN": TOKEN}
    )
    assert loaded is not None
    assert (loaded.endpoint, loaded.token) == ("https://two-x.example/mcp", "from-client-json")

    save_config({"endpoint": "https://hermes-setup.example/mcp"}, str(hermes_home))
    alone = load_config(
        str(hermes_home),
        env={"LIBRARIAN_CONFIG": str(tmp_path / "none"), "LIBRARIAN_AGENT_TOKEN": TOKEN},
    )
    assert alone is not None
    assert (alone.endpoint, alone.token) == ("https://hermes-setup.example/mcp", TOKEN)
