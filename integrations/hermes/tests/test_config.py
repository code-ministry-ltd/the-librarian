"""Config handling — non-secret JSON under $HERMES_HOME, token from env only."""

from __future__ import annotations

import json
import os
from pathlib import Path

from librarian.provider import (
    LibrarianProvider,
    config_schema,
    load_config,
    save_config,
)


def test_load_and_save_round_trip(tmp_path) -> None:
    hermes_home = str(tmp_path)
    save_config(
        {"endpoint": "https://e/mcp", "agent_id": "a1", "project_key": "p1", "timeout_ms": 5000},
        hermes_home,
    )
    cfg = load_config(hermes_home, {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg is not None
    assert cfg.endpoint == "https://e/mcp"
    assert cfg.token == "tok"
    assert cfg.agent_id == "a1"
    assert cfg.project_key == "p1"
    assert cfg.timeout_ms == 5000


def test_token_is_never_written_to_disk(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp", "token": "super-secret"}, str(tmp_path))
    path = tmp_path / "librarian" / "config.json"
    on_disk = path.read_text(encoding="utf-8")
    assert "super-secret" not in on_disk
    assert "token" not in json.loads(on_disk)


def test_config_file_and_dir_permissions_are_tight(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    path = tmp_path / "librarian" / "config.json"
    assert oct(os.stat(path).st_mode & 0o777) == "0o600"
    assert oct(os.stat(path.parent).st_mode & 0o777) == "0o700"


def test_load_config_returns_none_when_token_missing(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    assert load_config(str(tmp_path), {}) is None


def test_load_config_returns_none_when_endpoint_missing(tmp_path) -> None:
    save_config({"agent_id": "a1"}, str(tmp_path))
    assert load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"}) is None


def test_load_config_returns_none_on_corrupt_json(tmp_path) -> None:
    path = Path(tmp_path) / "librarian" / "config.json"
    path.parent.mkdir(parents=True)
    path.write_text("{not json", encoding="utf-8")
    assert load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"}) is None


def test_load_config_defaults_timeout_when_absent_or_bad(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp", "timeout_ms": "soon"}, str(tmp_path))
    cfg = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg is not None and cfg.timeout_ms == 15000


def test_config_schema_declares_token_as_env_secret() -> None:
    fields = {f["key"]: f for f in config_schema()}
    assert set(fields) == {
        "endpoint",
        "token",
        "agent_id",
        "project_key",
        "auto_save",
        "journal",
        "timeout_ms",
    }
    assert fields["token"]["secret"] is True
    assert fields["token"]["env_var"] == "LIBRARIAN_AGENT_TOKEN"
    assert fields["endpoint"]["required"] is True
    assert "url" not in fields["endpoint"]
    assert fields["auto_save"]["default"] is True
    assert fields["journal"]["default"] is True


def test_is_available_lazy_loads_from_hermes_home_env(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    env = {"HERMES_HOME": str(tmp_path), "LIBRARIAN_AGENT_TOKEN": "tok"}
    assert LibrarianProvider(env=env).is_available() is True
    assert LibrarianProvider(env={"HERMES_HOME": str(tmp_path)}).is_available() is False


def test_is_available_falls_back_to_dot_hermes_under_home(tmp_path) -> None:
    hermes_home = tmp_path / ".hermes"
    save_config({"endpoint": "https://e/mcp"}, str(hermes_home))
    env = {"HOME": str(tmp_path), "LIBRARIAN_AGENT_TOKEN": "tok"}
    assert LibrarianProvider(env=env).is_available() is True


def test_initialize_wires_client_from_hermes_home_kwarg(tmp_path) -> None:
    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    p = LibrarianProvider(env={"LIBRARIAN_AGENT_TOKEN": "tok"})
    p.initialize("sess-1", hermes_home=str(tmp_path), platform="cli")
    assert p._client is not None


def test_provider_save_config_delegates(tmp_path) -> None:
    LibrarianProvider(env={}).save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    assert (tmp_path / "librarian" / "config.json").exists()


def test_load_config_reads_token_from_hermes_secret_scope(tmp_path, monkeypatch) -> None:
    """When env is not injected, load_config reads LIBRARIAN_AGENT_TOKEN via
    agent.secret_scope.get_secret (profile-scoped under Hermes multiplexing)."""
    import sys
    import types

    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    monkeypatch.setenv("LIBRARIAN_AGENT_TOKEN", "wrong-os-env-token")

    fake_scope = types.ModuleType("agent.secret_scope")
    fake_scope.get_secret = lambda name: "scoped-token" if name == "LIBRARIAN_AGENT_TOKEN" else None  # type: ignore[attr-defined]
    fake_agent = types.ModuleType("agent")
    fake_agent.secret_scope = fake_scope  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "agent", fake_agent)
    monkeypatch.setitem(sys.modules, "agent.secret_scope", fake_scope)

    cfg = load_config(str(tmp_path))
    assert cfg is not None
    assert cfg.token == "scoped-token"


def test_load_config_fails_closed_when_secret_scope_raises(tmp_path, monkeypatch) -> None:
    """If agent.secret_scope.get_secret raises (e.g. UnscopedSecretError under
    multiplexing), never fall back to bare os.environ."""
    import sys
    import types

    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    monkeypatch.setenv("LIBRARIAN_AGENT_TOKEN", "leaked-os-env-token")

    def _boom(_name: str) -> str:
        raise RuntimeError("unscoped secret access under multiplexing")

    fake_scope = types.ModuleType("agent.secret_scope")
    fake_scope.get_secret = _boom  # type: ignore[attr-defined]
    fake_agent = types.ModuleType("agent")
    fake_agent.secret_scope = fake_scope  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "agent", fake_agent)
    monkeypatch.setitem(sys.modules, "agent.secret_scope", fake_scope)

    assert load_config(str(tmp_path)) is None


def test_read_and_write_config_fields_round_trip(tmp_path) -> None:
    """Dashboard STORAGE_PROVIDER hooks merge non-secret fields, clear None keys,
    and never write token to disk."""
    p = LibrarianProvider(env={})
    p.write_config_fields(
        {
            "endpoint": "https://librarian.example.com/mcp",
            "token": "should-never-hit-disk",
            "agent_id": "hermes-1",
            "project_key": "proj-a",
            "timeout_ms": 20000,
        },
        str(tmp_path),
    )

    cfg_path = tmp_path / "librarian" / "config.json"
    on_disk = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert "token" not in on_disk
    assert on_disk == {
        "endpoint": "https://librarian.example.com/mcp",
        "agent_id": "hermes-1",
        "project_key": "proj-a",
        "timeout_ms": 20000,
    }

    read = p.read_config_fields(str(tmp_path))
    assert read == {"values": on_disk, "placeholders": {}}

    # Partial update + clearing optional fields with None preserves untouched keys.
    p.write_config_fields({"agent_id": None, "timeout_ms": None}, str(tmp_path))
    read_after = p.read_config_fields(str(tmp_path))
    assert read_after["values"] == {
        "endpoint": "https://librarian.example.com/mcp",
        "project_key": "proj-a",
    }


def test_write_config_fields_rejects_invalid_endpoint_and_timeout(tmp_path) -> None:
    import pytest

    p = LibrarianProvider(env={})
    with pytest.raises(ValueError, match="http:// or https://"):
        p.write_config_fields({"endpoint": "ftp://bad.example.com/mcp"}, str(tmp_path))
    with pytest.raises(ValueError, match="embed credentials"):
        p.write_config_fields({"endpoint": "https://user:pass@example.com/mcp"}, str(tmp_path))
    with pytest.raises(ValueError, match="greater than 0"):
        p.write_config_fields({"timeout_ms": 0}, str(tmp_path))


def test_unavailable_reason_explains_missing_config(tmp_path) -> None:
    assert "endpoint" in LibrarianProvider(env={"HERMES_HOME": str(tmp_path)}).unavailable_reason()
    assert (
        "LIBRARIAN_AGENT_TOKEN"
        in LibrarianProvider(env={"HERMES_HOME": str(tmp_path)}).unavailable_reason()
    )

    save_config({"endpoint": "https://e/mcp"}, str(tmp_path))
    missing_tok = LibrarianProvider(env={"HERMES_HOME": str(tmp_path)}).unavailable_reason()
    assert "LIBRARIAN_AGENT_TOKEN" in missing_tok
    assert "endpoint" not in missing_tok

    ready = LibrarianProvider(
        env={"HERMES_HOME": str(tmp_path), "LIBRARIAN_AGENT_TOKEN": "tok"}
    ).unavailable_reason()
    assert ready == ""


def test_resolve_cwd_prefers_hermes_runtime_cwd(monkeypatch, tmp_path) -> None:
    import sys
    import types

    from librarian.provider import _resolve_cwd

    fake_rcwd = types.ModuleType("agent.runtime_cwd")
    fake_rcwd.resolve_agent_cwd = lambda: str(tmp_path)  # type: ignore[attr-defined]
    fake_agent = types.ModuleType("agent")
    fake_agent.runtime_cwd = fake_rcwd  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "agent", fake_agent)
    monkeypatch.setitem(sys.modules, "agent.runtime_cwd", fake_rcwd)

    assert _resolve_cwd() == str(tmp_path)


def test_legacy_librarian_plugin_config_is_read_as_fallback_and_migrated_on_save(
    tmp_path,
) -> None:
    """Existing installs with $HERMES_HOME/librarian-plugin/config.json still load
    cleanly, and saving writes to $HERMES_HOME/librarian/config.json which takes
    precedence thereafter."""
    legacy = tmp_path / "librarian-plugin" / "config.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(
        json.dumps({"endpoint": "https://legacy.example.com/mcp", "agent_id": "old-id"}),
        encoding="utf-8",
    )

    cfg = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg is not None
    assert cfg.endpoint == "https://legacy.example.com/mcp"
    assert cfg.agent_id == "old-id"

    p = LibrarianProvider(env={})
    assert p.read_config_fields(str(tmp_path))["values"] == {
        "endpoint": "https://legacy.example.com/mcp",
        "agent_id": "old-id",
    }

    # Saving writes to the canonical $HERMES_HOME/librarian/config.json path,
    # preserving untouched fields from the legacy file.
    p.write_config_fields({"project_key": "proj-1"}, str(tmp_path))
    canonical = tmp_path / "librarian" / "config.json"
    assert canonical.exists()
    assert json.loads(canonical.read_text(encoding="utf-8")) == {
        "endpoint": "https://legacy.example.com/mcp",
        "agent_id": "old-id",
        "project_key": "proj-1",
    }

    # Once canonical exists, it takes precedence over legacy.
    p.write_config_fields({"endpoint": "https://new.example.com/mcp"}, str(tmp_path))
    cfg2 = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg2 is not None
    assert cfg2.endpoint == "https://new.example.com/mcp"


def test_legacy_config_auto_migrates_to_canonical_path_on_read(tmp_path) -> None:
    """Reading a legacy $HERMES_HOME/librarian-plugin/config.json automatically
    copies it to $HERMES_HOME/librarian/config.json so Hermes's Web Dashboard
    reflects the saved settings without requiring a re-save."""
    legacy = tmp_path / "librarian-plugin" / "config.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(
        json.dumps({"endpoint": "https://legacy.example.com/mcp", "agent_id": "old-id"}),
        encoding="utf-8",
    )

    canonical = tmp_path / "librarian" / "config.json"
    assert not canonical.exists()

    cfg = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg is not None
    assert canonical.exists()
    assert json.loads(canonical.read_text(encoding="utf-8")) == {
        "endpoint": "https://legacy.example.com/mcp",
        "agent_id": "old-id",
    }


def test_is_available_uses_hermes_constants_per_call_and_initialize_uses_own_home(
    tmp_path, monkeypatch
) -> None:
    """Under a multi-profile gateway, is_available() resolves hermes_home via
    hermes_constants.get_hermes_home() per call without caching self._config,
    and initialize() always loads config from the hermes_home it receives."""
    import sys
    import types

    launch_home = tmp_path / "launch-profile"
    routed_home = tmp_path / "routed-profile"
    save_config(
        {"endpoint": "https://launch.example.com/mcp", "project_key": "launch"},
        str(launch_home),
    )
    save_config(
        {"endpoint": "https://routed.example.com/mcp", "project_key": "routed"},
        str(routed_home),
    )

    active_home = [launch_home]
    fake_constants = types.ModuleType("hermes_constants")
    fake_constants.get_hermes_home = lambda: active_home[0]  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "hermes_constants", fake_constants)

    fake_scope = types.ModuleType("agent.secret_scope")
    fake_scope.get_secret = lambda name: "tok" if name == "LIBRARIAN_AGENT_TOKEN" else None  # type: ignore[attr-defined]
    fake_agent = types.ModuleType("agent")
    fake_agent.secret_scope = fake_scope  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "agent", fake_agent)
    monkeypatch.setitem(sys.modules, "agent.secret_scope", fake_scope)

    p = LibrarianProvider()
    assert p.is_available() is True
    # Switch active profile to an unconfigured dir — is_available must not be stale.
    empty_home = tmp_path / "empty-profile"
    active_home[0] = empty_home
    assert p.is_available() is False

    # initialize() must always load config from its own hermes_home argument,
    # even after is_available() ran against the launch profile.
    active_home[0] = launch_home
    assert p.is_available() is True
    p.initialize("sess-routed", hermes_home=str(routed_home))
    assert p._config is not None
    assert p._config.endpoint == "https://routed.example.com/mcp"
    assert p._config.project_key == "routed"


def test_auto_save_and_journal_config_fields_round_trip_and_disable(tmp_path) -> None:
    """auto_save and journal are boolean config.json fields (default True) that
    disable per-turn capture and journal injection when set to False."""
    import pytest
    from _helpers import PRIMER, FakeClient

    p = LibrarianProvider(env={"LIBRARIAN_AGENT_TOKEN": "tok"})
    p.write_config_fields(
        {
            "endpoint": "https://librarian.example.com/mcp",
            "auto_save": False,
            "journal": False,
        },
        str(tmp_path),
    )

    read = p.read_config_fields(str(tmp_path))
    assert read["values"]["auto_save"] is False
    assert read["values"]["journal"] is False

    cfg = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": "tok"})
    assert cfg is not None
    assert cfg.auto_save is False
    assert cfg.journal is False

    client = FakeClient(journal="# Journal\n\n## recent\n")
    prov = LibrarianProvider(client=client, config=cfg, env={})
    assert prov._auto_save_enabled() is False
    assert prov.system_prompt_block() == PRIMER
    assert client.journal_fetches == []

    with pytest.raises(ValueError, match="must be a boolean"):
        p.write_config_fields({"auto_save": "no"}, str(tmp_path))
