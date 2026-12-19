"""Tests for LibrarianProvider v2 tool dispatch, primer-only prompt, and fail-soft behaviour."""

from __future__ import annotations

import json
from pathlib import Path

from librarian.client import LibrarianClient
from librarian.provider import LibrarianConfig, LibrarianProvider
from tests._helpers import ENDPOINT, PRIMER, TOKEN, FakeClient, server_down_transport


def test_system_prompt_block_returns_primer_only_and_caches_once() -> None:
    client = FakeClient(primer=PRIMER)
    provider = LibrarianProvider(client=client, config=LibrarianConfig(ENDPOINT, TOKEN))

    first = provider.system_prompt_block()
    second = provider.system_prompt_block()
    assert first == PRIMER
    assert second == PRIMER
    assert client.primer_fetches == 1
    assert not hasattr(client, "fetch_journal")


def test_system_prompt_block_fails_soft_and_retries_after_transient_error() -> None:
    client = FakeClient(primer=PRIMER, primer_fail=True)
    provider = LibrarianProvider(client=client, config=LibrarianConfig(ENDPOINT, TOKEN))

    assert provider.system_prompt_block() == ""
    client.primer_fail = False
    assert provider.system_prompt_block() == PRIMER
    assert client.primer_fetches == 2


def test_system_prompt_block_adds_org_banner_only_when_private_mode_disabled() -> None:
    strict = FakeClient(primer=PRIMER, allow_private_mode=False, org_name="Acme")
    provider = LibrarianProvider(client=strict, config=LibrarianConfig(ENDPOINT, TOKEN))
    block = provider.system_prompt_block()
    assert block.startswith(PRIMER.rstrip())
    assert "private mode is disabled by your organisation (Acme)" in block
    assert "Capture pauses for conversations that are already private." in block

    relaxed = FakeClient(primer=PRIMER, allow_private_mode=True)
    provider2 = LibrarianProvider(client=relaxed, config=LibrarianConfig(ENDPOINT, TOKEN))
    assert provider2.system_prompt_block() == PRIMER


def test_shelf_policy_is_cached_and_still_refuses_offline_even_without_a_primer(
    tmp_path: Path,
) -> None:
    strict = FakeClient(primer=PRIMER, allow_private_mode=False, org_name="Acme")
    first = LibrarianProvider(client=strict, config=LibrarianConfig(ENDPOINT, TOKEN))
    first.initialize("s1", hermes_home=str(tmp_path))
    assert (
        "Capture pauses for conversations that are already private." in first.system_prompt_block()
    )
    assert (tmp_path / "librarian" / "server-policy.json").is_file()

    # Next session starts offline: no policy answer and no primer. The cached org policy
    # still applies, and the banner is returned on its own.
    offline = FakeClient(primer_fail=True, policy_reachable=False)
    second = LibrarianProvider(client=offline, config=LibrarianConfig(ENDPOINT, TOKEN))
    second.initialize("s2", hermes_home=str(tmp_path))
    block = second.system_prompt_block()
    assert block.startswith("Librarian: private mode is disabled by your organisation (Acme)")
    assert second._allow_private_mode() is False


def test_local_override_banner_does_not_blame_the_organisation() -> None:
    client = FakeClient(primer=PRIMER, allow_private_mode=True)
    provider = LibrarianProvider(
        client=client,
        config=LibrarianConfig(ENDPOINT, TOKEN, allow_private_mode=False),
    )
    block = provider.system_prompt_block()
    assert "disabled for this Hermes profile" in block
    assert "organisation" not in block

    # With both the local override and the org ban, the org's message wins.
    both = LibrarianProvider(
        client=FakeClient(primer=PRIMER, allow_private_mode=False, org_name="Acme"),
        config=LibrarianConfig(ENDPOINT, TOKEN, allow_private_mode=False),
    )
    assert "disabled by your organisation (Acme)" in both.system_prompt_block()


def test_team_policy_refusal_matches_the_js_capture_helpers() -> None:
    from librarian.privacy import PRIVATE_MODE_REFUSAL

    js = (Path(__file__).resolve().parents[2] / "_shared" / "capture-helpers.mjs").read_text(
        encoding="utf-8"
    )
    assert f'"{PRIVATE_MODE_REFUSAL}"' in js


def test_handle_tool_call_proxies_v2_read_only_tools_and_rejects_v1_writes() -> None:
    client = FakeClient(responses={"search_sessions": '{"matches":[]}'})
    provider = LibrarianProvider(client=client, config=LibrarianConfig(ENDPOINT, TOKEN))

    ok_raw = provider.handle_tool_call("search_sessions", {"query": "sqlite", "mode": "exact"})
    assert json.loads(ok_raw) == {"ok": True, "result": '{"matches":[]}'}
    assert client.calls == [("search_sessions", {"query": "sqlite", "mode": "exact"})]

    for removed in ("remember", "flag_memory", "store_handoff", "journal"):
        err = json.loads(provider.handle_tool_call(removed, {}))
        assert err["ok"] is False
        assert err["error"]["kind"] == "unknown_tool"


def test_handle_tool_call_fails_soft_when_server_is_down() -> None:
    client = LibrarianClient(ENDPOINT, TOKEN, transport=server_down_transport)
    provider = LibrarianProvider(client=client, config=LibrarianConfig(ENDPOINT, TOKEN))

    raw = provider.handle_tool_call("list_sessions", {"limit": 5})
    parsed = json.loads(raw)
    assert parsed["ok"] is False
    assert parsed["error"]["kind"] == "network"
    assert TOKEN not in raw


def test_initialize_is_available_and_shutdown(tmp_path: Path) -> None:
    home = str(tmp_path)
    provider = LibrarianProvider(env={"HERMES_HOME": home, "LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert provider.is_available() is False
    assert "endpoint" in provider.unavailable_reason().lower()

    provider.save_config({"endpoint": ENDPOINT}, home)
    assert provider.is_available() is True
    assert provider.unavailable_reason() == ""

    provider.initialize("hermes-s1", hermes_home=home)
    provider.on_session_switch("hermes-s2")
    provider.shutdown()
    assert provider.system_prompt_block() == ""


def test_unconfigured_profile_does_not_use_machine_account(tmp_path: Path) -> None:
    """A machine install cannot grant a Hermes profile access to its account."""
    client = tmp_path / "client.json"
    client.write_text(json.dumps({"mcpUrl": ENDPOINT, "token": TOKEN}), encoding="utf-8")
    home = str(tmp_path / "unconfigured-profile")
    provider = LibrarianProvider(env={"HERMES_HOME": home, "LIBRARIAN_CONFIG": str(client)})
    assert provider.is_available() is False
    assert "hermes memory setup" in provider.unavailable_reason()
    assert "install" not in provider.unavailable_reason().lower()
    provider.initialize("unconfigured-session", hermes_home=home)
    assert (
        json.loads(provider.handle_tool_call("list_sessions", {}))["error"]["kind"]
        == "unconfigured"
    )

    missing = LibrarianProvider(
        env={"HERMES_HOME": str(tmp_path / "h"), "LIBRARIAN_CONFIG": str(tmp_path / "none")}
    )
    assert missing.is_available() is False
    assert "hermes memory setup" in missing.unavailable_reason()
    assert "install" not in missing.unavailable_reason().lower()
