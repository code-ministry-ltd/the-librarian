"""Tests for v2 pure capture transforms, redaction, tool breadcrumbs, and .librarianignore."""

from __future__ import annotations

from pathlib import Path

from librarian.capture import (
    PRIVATE_OFF,
    PRIVATE_ON,
    build_v2_deltas,
    extract_usage_events,
    filter_private_exchange,
    turn_pair_to_turns,
)
from librarian.privacy import (
    format_tool_breadcrumb,
    is_project_ignored,
    is_secret_key_name,
    redact_secrets,
)


def test_redact_secrets_is_idempotent_and_preserves_llm_token_telemetry() -> None:
    # Assemble secret-shaped fixtures dynamically (GitGuardian fixture rule).
    sk_key = "-".join(["sk", "proj", "hermestest9876543210abcd"])
    gh_tok = "_".join(["ghp", "A" * 38])
    sample = f"key={sk_key} gh={gh_tok} input_tokens=4500 maxTokens=8192 Bearer " + "x" * 16

    redacted, count = redact_secrets(sample)
    assert count >= 3
    assert sk_key not in redacted
    assert gh_tok not in redacted
    assert "input_tokens=4500" in redacted
    assert "maxTokens=8192" in redacted
    assert not is_secret_key_name("input_tokens")
    assert is_secret_key_name("api_key")

    second, count2 = redact_secrets(redacted)
    assert second == redacted
    assert count2 == 0


def test_format_tool_breadcrumb_is_failure_aware_and_redacts_secrets() -> None:
    secret_val = "-".join(["sk", "ant", "secretval1234567890abcdef"])
    ok_bc = format_tool_breadcrumb(
        "read_file",
        {"path": "packages/core/src/schema.ts"},
        ok=True,
        output="very long file contents...",
    )
    assert ok_bc["tool_ok"] == 1
    assert ok_bc["text"] == "read_file() -> ok"

    fail_bc = format_tool_breadcrumb(
        "bash",
        {"command": "pnpm test", "api_key": secret_val},
        ok=False,
        exit_code=1,
        stderr=f"Error: SQLITE_BUSY with {secret_val}",
    )
    assert fail_bc["tool_ok"] == 0
    assert "exit 1" in fail_bc["text"]
    assert "SQLITE_BUSY" in fail_bc["text"]
    assert secret_val not in fail_bc["text"]
    assert "pnpm test" not in fail_bc["text"]


def test_librarianignore_supports_directory_prefixes_negation_dot_and_home_guard(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / ".librarianignore").write_text(
        "client-secret-*\n!client-secret-public\nclients/acme\n", encoding="utf-8"
    )

    env = {"HOME": str(home), "XDG_CONFIG_HOME": str(home / ".config")}

    ignored_repo = home / "client-secret-a"
    ignored_repo.mkdir()
    assert is_project_ignored(str(ignored_repo), env) is True

    negated_repo = home / "client-secret-public"
    negated_repo.mkdir()
    assert is_project_ignored(str(negated_repo), env) is False

    # Directory-prefix semantics: `clients/acme` ignores nested subdirs (case-insensitive).
    acme_nested = home / "work" / "Clients" / "Acme" / "backend"
    acme_nested.mkdir(parents=True)
    assert is_project_ignored(str(acme_nested), env) is True

    # Repo-local negation (`!clients/acme`) overrides global rule cleanly.
    acme_allowed = home / "work" / "clients" / "acme" / "open-sdk"
    (acme_allowed / ".git").mkdir(parents=True)
    (acme_allowed / ".librarianignore").write_text("!clients/acme\n", encoding="utf-8")
    assert is_project_ignored(str(acme_allowed), env) is False

    # Running directly inside $HOME must NOT treat $HOME/.librarianignore as a repo-local sentinel.
    assert is_project_ignored(str(home), env) is False

    # Repo-local `.librarianignore` with `.` wildcard or nested path prefix opts out subtree.
    local_repo = home / "work" / "private-app"
    (local_repo / ".git").mkdir(parents=True)
    (local_repo / "secret" / "sub" / "deep").mkdir(parents=True)
    (local_repo / ".librarianignore").write_text("secret/sub\n", encoding="utf-8")
    assert is_project_ignored(str(local_repo / "secret" / "sub" / "deep"), env) is True

    dot_repo = home / "work" / "dot-optout"
    (dot_repo / ".git").mkdir(parents=True)
    (dot_repo / ".librarianignore").write_text(".\n", encoding="utf-8")
    assert is_project_ignored(str(dot_repo), env) is True


def test_filter_private_exchange_strips_prose_and_hashes_private_usage_id() -> None:
    turns = turn_pair_to_turns(
        f"Go private {PRIVATE_ON} salary details",
        "Understood, off the record.",
    )
    usage = extract_usage_events(
        {
            "model": "claude-sonnet-4-6",
            "input_tokens": 500,
            "cache_read_input_tokens": 1000,
            "output_tokens": 80,
        },
        conv_id="real-session-secret-42",
        seq=3,
    )
    filtered = filter_private_exchange(
        turns,
        start_private=False,
        allow_private_mode=True,
        start_turn_seq=4,
        usage=usage,
    )
    assert filtered["public_turns"] == []
    assert filtered["public_usage"] == []
    assert filtered["end_private"] is True
    assert filtered["end_turn_seq"] == 4
    assert len(filtered["private_usage"]) == 1
    priv_u = filtered["private_usage"][0]
    assert priv_u["is_private"] is True
    assert priv_u["id"].startswith("priv:")
    assert "real-session-secret-42" not in priv_u["id"]

    deltas = build_v2_deltas(
        conv_id="real-session-secret-42",
        seq=3,
        public_turns=filtered["public_turns"],
        public_usage=filtered["public_usage"],
        private_usage=filtered["private_usage"],
        project="secret-project",
        machine="dev-box",
    )
    assert deltas["public_payload"] is None
    priv_payload = deltas["private_usage_payload"]
    assert priv_payload is not None
    assert "conv_id" not in priv_payload
    assert "project" not in priv_payload
    assert priv_payload["is_private"] is True
    assert priv_payload["turns"] == []


def test_allow_private_mode_false_keeps_turns_for_org_compliance() -> None:
    turns = turn_pair_to_turns(f"{PRIVATE_ON} audited message", "Audited reply")
    filtered = filter_private_exchange(
        turns,
        start_private=True,
        allow_private_mode=False,
        start_turn_seq=0,
    )
    assert len(filtered["public_turns"]) == 2
    assert [t["seq"] for t in filtered["public_turns"]] == [1, 2]
    assert filtered["end_private"] is False


def test_private_off_closes_span_for_next_exchange() -> None:
    turns = turn_pair_to_turns(f"Back on record {PRIVATE_OFF}", "Resumed.")
    filtered = filter_private_exchange(turns, start_private=True, allow_private_mode=True)
    assert filtered["public_turns"] == []
    assert filtered["end_private"] is False


def test_reasoning_is_included_in_openai_completion_tokens() -> None:
    usage = extract_usage_events(
        {
            "model": "demo",
            "completion_tokens": 19,
            "completion_tokens_details": {"reasoning_tokens": 7},
        },
        conv_id="demo",
        seq=1,
    )
    assert usage[0]["output"] == 12
    assert usage[0]["reasoning"] == 7
