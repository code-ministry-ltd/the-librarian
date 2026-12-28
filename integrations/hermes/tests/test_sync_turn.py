"""End-to-end provider capture tests: sync_turn, privacy wire stripping, retries, and org policy."""

from __future__ import annotations

import json
import os
import socket
import time
from pathlib import Path
from typing import Any

import pytest

from librarian.capture_state import read_capture_state
from librarian.client import LibrarianClient
from librarian.privacy import PRIVATE_OFF, PRIVATE_ON, toggle_privacy
from librarian.provider import LibrarianConfig, LibrarianProvider, load_config
from tests._helpers import ENDPOINT, TOKEN


def _make_recording_provider(
    tmp_path: Path,
    *,
    allow_private_mode: bool = True,
    fail_statuses: list[int] | None = None,
    env: dict[str, str] | None = None,
    auto_save: bool = True,
    config: LibrarianConfig | None = None,
) -> tuple[LibrarianProvider, list[dict[str, Any]]]:
    sent: list[dict[str, Any]] = []
    statuses = list(fail_statuses or [])

    def transport(
        method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        if url.endswith("/shelf/policy"):
            assert headers.get("Authorization") == f"Bearer {TOKEN}"
            return 200, json.dumps(
                {"shelf": {"kind": "org", "name": "Acme"}, "allow_private_mode": allow_private_mode}
            ).encode("utf-8")
        if url.endswith("/transcript"):
            payload = json.loads(body.decode("utf-8")) if body else {}
            sent.append({"raw": body.decode("utf-8") if body else "", "payload": payload})
            code = statuses.pop(0) if statuses else 200
            return code, json.dumps({"accepted": 200 <= code < 300}).encode("utf-8")
        return 404, b""

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    cfg = config or LibrarianConfig(
        ENDPOINT, TOKEN, machine="hermes-test-box", auto_save=auto_save, share_metadata=True
    )
    provider = LibrarianProvider(client=client, config=cfg, env=env or {"HOME": str(tmp_path)})
    provider.initialize("hermes-sess-100", hermes_home=str(tmp_path))
    return provider, sent


def test_sync_turn_redacts_secrets_captures_tools_and_strips_private_spans_on_wire(
    tmp_path: Path, monkeypatch: Any
) -> None:
    repo = tmp_path / "demo-repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.chdir(repo)

    provider, sent = _make_recording_provider(tmp_path)
    secret_val = "-".join(["sk", "proj", "hermeslive9876543210abcd"])

    # Turn 1: public turn with secret, failed tool breadcrumb, and token usage.
    provider.sync_turn(
        f"Check deploy key {secret_val}",
        "Migration failed on busy lock.",
        tool_calls=[
            {
                "name": "bash",
                "args": {"command": "pnpm migrate"},
                "ok": False,
                "exit_code": 1,
                "stderr": "Error: SQLITE_BUSY",
            }
        ],
        usage={
            "model": "claude-sonnet-4-6",
            "input_tokens": 400,
            "cache_read_input_tokens": 1200,
            "output_tokens": 90,
        },
    )
    assert len(sent) == 1
    p1 = sent[0]["payload"]
    assert p1["conv_id"] == "hermes:hermes-sess-100"
    assert p1["harness"] == "hermes"
    assert p1["project"] == "demo-repo"
    assert p1["machine"] == "hermes-test-box"
    assert [t["seq"] for t in p1["turns"]] == [1, 2, 3]
    assert [t["role"] for t in p1["turns"]] == ["user", "tool", "assistant"]
    assert p1["turns"][1]["tool_ok"] == 0
    assert "SQLITE_BUSY" in p1["turns"][1]["text"]
    assert secret_val not in sent[0]["raw"]
    assert "[REDACTED:" in p1["turns"][0]["text"]

    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    # Turn 2: private mode ON -> prose stripped on wire, anonymous SHA-256 usage shipped.
    provider.sync_turn(
        f"{PRIVATE_ON} private HR note",
        "Private reply",
        usage={"model": "claude-sonnet-4-6", "input_tokens": 300, "output_tokens": 50},
    )
    assert len(sent) == 2
    assert "hermes-sess-100" not in sent[1]["raw"]
    assert "private HR note" not in sent[1]["raw"]
    assert "demo-repo" not in sent[1]["raw"]
    assert sent[1]["payload"]["is_private"] is True
    assert sent[1]["payload"]["turns"] == []
    priv_id_1 = sent[1]["payload"]["usage"][0]["id"]
    assert priv_id_1.startswith("priv:")

    # Turn 3: still private -> distinct SHA-256 usage ID so multiple private turns don't collide!
    provider.sync_turn(
        "Second private question",
        "Second private answer",
        usage={"model": "claude-sonnet-4-6", "input_tokens": 200, "output_tokens": 40},
    )
    assert len(sent) == 3
    priv_id_2 = sent[2]["payload"]["usage"][0]["id"]
    assert priv_id_2.startswith("priv:")
    assert priv_id_2 != priv_id_1

    # Turn 4: private OFF -> transition turn skipped, next turn resumes public capture!
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    provider.sync_turn("Public follow-up", "Public reply", ts="2099-01-01T00:00:00Z")
    assert len(sent) == 4
    assert [t["seq"] for t in sent[3]["payload"]["turns"]] == [4, 5]

    # Session end ships `ended: True` because session had prior public turns and is now public.
    provider.on_session_end()
    assert len(sent) == 5
    assert sent[4]["payload"]["ended"] is True


def test_upgrade_from_1_54_6_keeps_private_capture_private_until_explicitly_disabled(
    tmp_path: Path,
) -> None:
    session_id = "hermes-sess-100"
    # The exact capture-file schema and location written by 1.54.6.
    legacy_file = tmp_path / "librarian-plugin" / "capture" / f"{session_id}.json"
    legacy_file.parent.mkdir(parents=True)
    legacy_file.write_text('{"seq": 8, "private": true}', encoding="utf-8")
    old = time.time() - 31 * 24 * 60 * 60
    os.utime(legacy_file, (old, old))

    provider, sent = _make_recording_provider(tmp_path)
    usage = {"model": "test-model", "input_tokens": 12}
    provider.sync_turn("First legacy private question", "Hidden reply", usage=usage)
    provider.on_session_end()

    restarted, after_restart = _make_recording_provider(tmp_path)
    restarted.sync_turn("Second legacy private question", "Hidden reply", usage=usage)
    assert len(sent) == len(after_restart) == 1
    for request in sent + after_restart:
        assert request["payload"]["is_private"] is True
        assert request["payload"]["turns"] == []
        assert request["payload"]["usage"][0]["input_uncached"] == 12
        assert session_id not in request["raw"]
        assert "private question" not in request["raw"]
        assert "Hidden reply" not in request["raw"]

    assert restarted.toggle_session_privacy(session_id).endswith("OFF.")
    restarted.sync_turn("Public follow-up", "Visible reply", ts="2099-01-01T00:00:00Z")
    assert len(after_restart) == 2
    assert after_restart[1]["payload"]["turns"][0]["text"] == "Public follow-up"


@pytest.mark.parametrize("reason", ["branch", "compression"])
@pytest.mark.parametrize("legacy", [False, True])
def test_continuing_a_private_conversation_under_a_new_id_stays_private(
    tmp_path: Path, reason: str, legacy: bool
) -> None:
    parent, child = "hermes-sess-100", "hermes-sess-101"
    provider, sent = _make_recording_provider(tmp_path)
    if legacy:
        legacy_file = tmp_path / "librarian-plugin" / "capture" / f"{parent}.json"
        legacy_file.parent.mkdir(parents=True)
        legacy_file.write_text('{"seq": 8, "private": true}', encoding="utf-8")
    else:
        assert provider.toggle_session_privacy(parent).endswith("ON.")

    provider.on_session_switch(child, parent_session_id=parent, reset=False, reason=reason)
    usage = {"model": "test-model", "input_tokens": 12}
    provider.sync_turn("Carried private question", "Hidden reply", usage=usage)
    assert [request["payload"]["turns"] for request in sent] == [[]]
    assert sent[0]["payload"]["is_private"] is True
    assert child not in sent[0]["raw"]

    # Turning the new conversation public leaves the original private.
    assert provider.toggle_session_privacy(child).endswith("OFF.")
    provider.sync_turn("Public follow-up", "Visible reply", ts="2099-01-01T00:00:00Z")
    assert sent[1]["payload"]["turns"][0]["text"] == "Public follow-up"
    provider.sync_turn("Original question", "Hidden reply", session_id=parent, usage=usage)
    assert sent[2]["payload"]["turns"] == []


def test_branch_keeps_closed_private_spans_and_resumes_public_capture(tmp_path: Path) -> None:
    parent, child = "hermes-sess-100", "hermes-sess-101"
    provider, sent = _make_recording_provider(tmp_path)
    before = "2000-01-01T00:00:00Z"
    provider.toggle_session_privacy(parent)
    during = time.time()
    time.sleep(0.002)
    provider.toggle_session_privacy(parent)
    provider.on_session_switch(child, parent_session_id=parent, reason="branch")
    usage = {"model": "test-model", "input_tokens": 12}
    provider.sync_turn("Copied private question", "Hidden reply", ts=during, usage=usage)
    provider.sync_turn("Earlier public question", "Visible reply", ts=before)
    provider.sync_turn("Later public question", "Visible reply", ts="2099-01-01T00:00:00Z")
    assert [[t["text"] for t in r["payload"]["turns"]] for r in sent] == [
        [],
        ["Earlier public question", "Visible reply"],
        ["Later public question", "Visible reply"],
    ]


def test_branch_with_unreadable_parent_privacy_starts_private(tmp_path: Path) -> None:
    provider, sent = _make_recording_provider(tmp_path)
    provider.toggle_session_privacy("hermes-sess-100")
    [ledger] = (tmp_path / "librarian" / "privacy").glob("*.json")
    ledger.write_text("not json", encoding="utf-8")
    provider.on_session_switch(
        "hermes-sess-101", parent_session_id="hermes-sess-100", reason="branch"
    )
    provider.sync_turn("Private question", "Hidden reply")
    assert sent == []
    assert provider.toggle_session_privacy("hermes-sess-101").endswith("OFF.")


def test_capture_pauses_until_inherited_privacy_can_be_saved(tmp_path: Path) -> None:
    child = "hermes-sess-101"
    provider, sent = _make_recording_provider(tmp_path)
    legacy_file = tmp_path / "librarian-plugin" / "capture" / "hermes-sess-100.json"
    legacy_file.parent.mkdir(parents=True)
    legacy_file.write_text('{"seq": 8, "private": true}', encoding="utf-8")
    blocker = tmp_path / "librarian"
    blocker.write_text("A file here stops the privacy directory being created.", encoding="utf-8")

    provider.on_session_switch(child, parent_session_id="hermes-sess-100", reason="compression")
    usage = {"model": "test-model", "input_tokens": 12}
    provider.sync_turn("Private question", "Hidden reply", usage=usage)
    assert sent == []
    assert "paused" in provider.toggle_session_privacy(child)

    blocker.unlink()
    provider.sync_turn("Still private question", "Hidden reply", usage=usage)
    assert [request["payload"]["turns"] for request in sent] == [[]]
    assert provider.toggle_session_privacy(child).endswith("OFF.")


@pytest.mark.parametrize(("reason", "reset"), [("resume", False), ("new_session", True)])
def test_switching_to_a_different_conversation_does_not_inherit_privacy(
    tmp_path: Path, reason: str, reset: bool
) -> None:
    provider, sent = _make_recording_provider(tmp_path)
    provider.toggle_session_privacy("hermes-sess-100")
    provider.on_session_switch(
        "hermes-sess-101", parent_session_id="hermes-sess-100", reset=reset, reason=reason
    )
    provider.sync_turn("Unrelated public question", "Visible reply")
    assert sent[0]["payload"]["turns"][0]["text"] == "Unrelated public question"


def test_never_ships_ended_for_private_only_session(tmp_path: Path, monkeypatch: Any) -> None:
    repo = tmp_path / "priv-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)

    provider, sent = _make_recording_provider(tmp_path)
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    provider.sync_turn(f"{PRIVATE_ON} secret", "secret reply")
    provider.on_session_end()
    assert sent == []


def test_retry_holds_state_on_http_failure_and_preserves_deterministic_turn_seq(
    tmp_path: Path, monkeypatch: Any
) -> None:
    repo = tmp_path / "retry-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)

    provider, sent = _make_recording_provider(tmp_path, fail_statuses=[503, 200])
    provider.sync_turn("First message", "First reply")
    assert read_capture_state(str(tmp_path), "hermes-sess-100")["seq"] == 0

    provider.sync_turn("First message", "First reply")
    assert len(sent) == 2
    assert [t["seq"] for t in sent[0]["payload"]["turns"]] == [1, 2]
    assert [t["seq"] for t in sent[1]["payload"]["turns"]] == [1, 2]
    assert read_capture_state(str(tmp_path), "hermes-sess-100")["seq"] == 1


def test_respects_org_allow_private_mode_false_and_librarianignore(
    tmp_path: Path, monkeypatch: Any
) -> None:
    repo = tmp_path / "audited-repo"
    (repo / ".git").mkdir(parents=True)
    monkeypatch.chdir(repo)

    provider, sent = _make_recording_provider(tmp_path, allow_private_mode=False)
    provider.sync_turn(f"{PRIVATE_ON} audited turn", "audited reply")
    assert len(sent) == 1
    assert len(sent[0]["payload"]["turns"]) == 2

    # Adding .librarianignore silences subsequent capture completely.
    (repo / ".librarianignore").write_text("*\n", encoding="utf-8")
    provider.sync_turn("Ignored turn", "Ignored reply")
    assert len(sent) == 1


def test_private_on_with_usage_fails_closed_across_http_503_and_network_errors(
    tmp_path: Path, monkeypatch: Any
) -> None:
    repo = tmp_path / "outage-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)

    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    # First POST (private usage) hits HTTP 503.
    provider, sent = _make_recording_provider(tmp_path, fail_statuses=[503, 200])
    provider.sync_turn(
        f"{PRIVATE_ON} sensitive health record",
        "Private reply 1",
        usage={"model": "claude-sonnet-4-6", "input_tokens": 120, "output_tokens": 30},
    )

    # Next turn (server back up, NO repeated marker) must still be stripped on the wire!
    provider.sync_turn(
        "SUPER_SECRET_FOLLOWUP_PROSE",
        "Private reply 2",
        usage={"model": "claude-sonnet-4-6", "input_tokens": 140, "output_tokens": 35},
    )
    assert len(sent) == 2
    for item in sent:
        assert "SUPER_SECRET_FOLLOWUP_PROSE" not in item["raw"]
        assert "sensitive health record" not in item["raw"]
        assert "hermes-sess-100" not in item["raw"]
        assert item["payload"]["is_private"] is True


def test_messages_current_exchange_only(tmp_path: Path) -> None:
    case = json.loads(Path(__file__).with_name("exchange-v1.json").read_text())
    provider, sent = _make_recording_provider(tmp_path)
    provider.sync_turn(
        "hidden flattened",
        "Failed",
        messages=[{"role": "user", "content": "hidden prior"}, *case["messages"]],
    )
    assert [t["text"] for t in sent[0]["payload"]["turns"]] == case["expected"]
    assert "hidden" not in sent[0]["raw"]
    provider.sync_turn(PRIVATE_ON, "private")
    provider.sync_turn("Example " + PRIVATE_OFF, "private")
    provider.sync_turn("private", "private")
    assert len(sent) == 4


def test_only_explicit_toggle_resumes_capture(tmp_path: Path) -> None:
    provider, sent = _make_recording_provider(tmp_path)
    off = (
        f"Private mode is OFF. {PRIVATE_OFF} — normal automatic "
        "transcript capture resumed forward-only."
    )

    def exchange(user: str, reply: str, *, ts: str | None = None) -> None:
        kwargs: dict[str, Any] = {
            "messages": [
                {"role": "user", "content": user},
                {"role": "assistant", "content": reply},
            ],
        }
        if ts is not None:
            kwargs["ts"] = ts
        provider.sync_turn("", "", **kwargs)

    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    exchange("hidden", PRIVATE_ON)
    exchange(off + " is an example", "hidden")
    exchange("hidden", "hidden")
    exchange(off, "hidden")
    assert not sent
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    exchange("public", "visible", ts="2099-01-01T00:00:00Z")
    assert [t["text"] for t in sent[0]["payload"]["turns"]] == ["public", "visible"]


def test_privacy_is_scoped_to_each_profile(tmp_path: Path) -> None:
    shared_env = {"HOME": str(tmp_path)}
    one, first = _make_recording_provider(tmp_path / "one", env=shared_env)
    two, second = _make_recording_provider(tmp_path / "two", env=shared_env)
    assert one.toggle_session_privacy("hermes-sess-100").endswith("ON.")
    one.sync_turn("First profile private", "Hidden", usage={"model": "model", "input_tokens": 10})
    two.sync_turn("Second profile public", "Visible")
    assert first[0]["payload"]["is_private"] is True
    assert first[0]["payload"]["machine"] == "hermes-test-box"
    assert second[0]["payload"]["turns"][0]["text"] == "Second profile public"


def test_existing_private_flag_pauses_when_shelf_policy_disallows_privacy(tmp_path: Path) -> None:
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    provider, sent = _make_recording_provider(tmp_path, allow_private_mode=False)
    provider.sync_turn("Still private after account change", "Hidden")
    assert not sent
    assert provider.toggle_session_privacy("hermes-sess-100").endswith("OFF.")
    provider.sync_turn("Public again", "Visible", ts="2099-01-01T00:00:00Z")
    assert sent[0]["payload"]["turns"][0]["text"] == "Public again"


def test_delayed_private_exchange_delivered_after_off_transition_stays_private(
    tmp_path: Path, monkeypatch: Any
) -> None:
    """A delayed background sync_turn callback that ran while private must never be sent
    as public after the user toggles privacy OFF."""
    import time
    from datetime import UTC, datetime

    clock_ms = [1_780_010_000_000]
    monkeypatch.setattr(time, "time_ns", lambda: clock_ms[0] * 1_000_000)

    provider, sent = _make_recording_provider(tmp_path)

    # 1. Privacy ON at t=0.
    assert provider.toggle_session_privacy("hermes-sess-100").endswith("ON.")

    # 2. Private turn starts at t=+5s (both with on_turn_start and a separate timestamped turn).
    clock_ms[0] += 5_000
    provider.on_turn_start(1, "Delayed secret via hook")
    private_iso = datetime.fromtimestamp(clock_ms[0] / 1000, tz=UTC).isoformat()

    # 3. User toggles privacy OFF at t=+10s BEFORE the background sync_turn runs.
    clock_ms[0] += 5_000
    assert provider.toggle_session_privacy("hermes-sess-100").endswith("OFF.")

    # 4a. Delayed exchange with explicit timestamp inside the private interval -> stripped!
    provider.sync_turn(
        "Delayed timestamped secret",
        "Private reply",
        ts=private_iso,
        usage={"model": "claude-sonnet-4-6", "input_tokens": 120, "output_tokens": 30},
    )
    assert len(sent) == 1
    assert sent[0]["payload"]["is_private"] is True
    assert sent[0]["payload"]["turns"] == []
    assert "Delayed timestamped secret" not in sent[0]["raw"]
    assert "hermes-sess-100" not in sent[0]["raw"]

    # 4b. Delayed exchange attributed via on_turn_start (no explicit ts) -> stripped!
    provider.sync_turn(
        "Delayed secret via hook",
        "Private hook reply",
        usage={"model": "claude-sonnet-4-6", "input_tokens": 90, "output_tokens": 20},
    )
    assert len(sent) == 2
    assert sent[1]["payload"]["is_private"] is True
    assert "Delayed secret via hook" not in sent[1]["raw"]

    # 4c. Undated exchange with no matching on_turn_start cannot prove it was public -> withheld!
    provider.sync_turn("Unattributed delayed secret", "Hidden")
    # 4d. Unparseable timestamp also fails closed -> withheld!
    provider.sync_turn("Bad timestamp secret", "Hidden", ts="not-a-timestamp")
    assert len(sent) == 2

    # 4e. New public turn starting strictly after OFF -> captured normally!
    clock_ms[0] += 5_000
    provider.on_turn_start(2, "Fresh public question")
    provider.sync_turn("Fresh public question", "Fresh public reply")
    assert len(sent) == 3
    assert [t["text"] for t in sent[2]["payload"]["turns"]] == [
        "Fresh public question",
        "Fresh public reply",
    ]


_TOOL_TURN: dict[str, Any] = {
    "tool_calls": [{"name": "bash", "ok": False, "exit_code": 1, "stderr": "Error: ENOENT"}],
    "usage": {"model": "test-model", "input_tokens": 12},
}


def _configured_1_54_6_profile(tmp_path: Path) -> LibrarianConfig:
    """Load a profile exactly as 1.54.6 left it on disk."""
    legacy = tmp_path / "librarian-plugin" / "config.json"
    legacy.parent.mkdir(parents=True)
    legacy.write_text(
        json.dumps(
            {"endpoint": ENDPOINT, "agent_id": "hermes", "auto_save": True, "journal": True}
        ),
        encoding="utf-8",
    )
    config = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert config is not None
    return config


@pytest.mark.parametrize("in_git_repo", [False, True])
def test_upgrade_from_1_54_6_sends_no_new_metadata_until_the_profile_opts_in(
    tmp_path: Path, monkeypatch: Any, in_git_repo: bool
) -> None:
    work = tmp_path / "work" / "secret-client-folder"
    work.mkdir(parents=True)
    if in_git_repo:
        (work / ".git").mkdir()
    monkeypatch.chdir(work)

    provider, sent = _make_recording_provider(tmp_path, config=_configured_1_54_6_profile(tmp_path))
    provider.sync_turn("Public question", "Public reply", **_TOOL_TURN)
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    provider.sync_turn(f"{PRIVATE_ON} private", "Private reply", usage=_TOOL_TURN["usage"])

    public, private = (r["payload"] for r in sent)
    assert [t["role"] for t in public["turns"]] == ["user", "assistant"]
    # Matches the CLI importer's Hermes ID (packages/cli/tests/hermes-import.test.ts).
    assert public["conv_id"] == "hermes:hermes-sess-100"
    assert public.get("project") == ("secret-client-folder" if in_git_repo else None)
    assert private["is_private"] is True
    for request in sent:
        assert "machine" not in request["payload"]
        assert socket.gethostname() not in request["raw"]
        assert "ENOENT" not in request["raw"]


def test_profile_opt_in_sends_machine_tools_and_folder_name(
    tmp_path: Path, monkeypatch: Any
) -> None:
    work = tmp_path / "scratch-folder"
    work.mkdir()
    monkeypatch.chdir(work)
    config = _configured_1_54_6_profile(tmp_path)
    provider = LibrarianProvider(config=config, env={})
    provider.write_config_fields({"share_metadata": True}, str(tmp_path))
    config = load_config(str(tmp_path), {"LIBRARIAN_AGENT_TOKEN": TOKEN})
    assert config is not None and config.share_metadata is True

    provider, sent = _make_recording_provider(tmp_path, config=config)
    provider.sync_turn("Public question", "Public reply", **_TOOL_TURN)
    toggle_privacy("hermes-sess-100", {"HOME": str(tmp_path)})
    provider.sync_turn(f"{PRIVATE_ON} private", "Private reply", usage=_TOOL_TURN["usage"])

    payload, private = (r["payload"] for r in sent)
    assert payload["conv_id"] == "hermes:hermes-sess-100"  # unchanged by the opt-in
    assert private["is_private"] is True
    assert private["machine"] == payload["machine"]
    assert payload["machine"] == socket.gethostname().strip()[:120]
    assert payload["project"] == "scratch-folder"
    assert [t["role"] for t in payload["turns"]] == ["user", "tool", "assistant"]
    assert "ENOENT" in payload["turns"][1]["text"]
