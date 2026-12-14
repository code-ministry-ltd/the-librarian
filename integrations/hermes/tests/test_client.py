"""Tests for the v2 Hermes HTTP client (MCP tools, Bearer primer, healthz, transcript)."""

from __future__ import annotations

import json
from typing import Any

import pytest

from librarian.client import LibrarianClient, LibrarianClientError
from tests._helpers import ENDPOINT, TOKEN, rpc_text_body, server_down_transport


def test_rejects_non_http_schemes_and_embedded_credentials() -> None:
    with pytest.raises(ValueError, match="http"):
        LibrarianClient("file:///etc/passwd", TOKEN)
    with pytest.raises(ValueError, match="credentials"):
        LibrarianClient("https://user:pass@librarian.example.com/mcp", TOKEN)


def test_call_tool_sends_bearer_and_hermes_harness_header() -> None:
    seen: list[dict[str, Any]] = []

    def transport(
        method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        seen.append({"method": method, "url": url, "body": body, "headers": headers})
        return 200, rpc_text_body('{"sessions":[]}')

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    out = client.call_tool("list_sessions", {"limit": 5})
    assert out == '{"sessions":[]}'
    assert seen[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"
    assert seen[0]["headers"]["X-Librarian-Harness"] == "hermes"
    assert "text/event-stream" in seen[0]["headers"]["Accept"]
    parsed = json.loads(seen[0]["body"])
    assert parsed["method"] == "tools/call"
    assert parsed["params"] == {"name": "list_sessions", "arguments": {"limit": 5}}


def test_fetch_primer_sends_bearer_header_on_v2_endpoint() -> None:
    seen: list[dict[str, Any]] = []

    def transport(
        method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        seen.append({"method": method, "url": url, "headers": headers})
        return 200, b"# Primer\nUse search_sessions."

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    text = client.fetch_primer()
    assert "Use search_sessions." in text
    assert seen[0]["url"] == "https://librarian.example.com/primer.md"
    assert seen[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"


def test_probe_healthz_sends_no_auth_header_and_reads_allow_private_mode() -> None:
    seen: list[dict[str, Any]] = []

    def transport(
        method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        seen.append({"url": url, "headers": headers})
        return 200, json.dumps({"status": "ok", "allow_private_mode": False}).encode("utf-8")

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    info = client.probe_healthz()
    assert info == {"reachable": True, "allow_private_mode": False}
    assert seen[0]["url"] == "https://librarian.example.com/healthz"
    assert "Authorization" not in seen[0]["headers"]


def test_probe_healthz_fails_soft_on_network_error() -> None:
    client = LibrarianClient(ENDPOINT, TOKEN, transport=server_down_transport)
    assert client.probe_healthz() == {"reachable": False, "allow_private_mode": True}


def test_errors_never_leak_bearer_token() -> None:
    def failing_transport(*_args: object) -> tuple[int, bytes]:
        raise OSError(f"boom Bearer {TOKEN}")

    client = LibrarianClient(ENDPOINT, TOKEN, transport=failing_transport)
    with pytest.raises(LibrarianClientError) as exc_info:
        client.call_tool("list_sessions", {})
    assert exc_info.value.kind == "network"
    assert TOKEN not in str(exc_info.value)


def test_post_transcript_returns_clean_ack_on_2xx_and_non_2xx() -> None:
    responses = [
        (200, json.dumps({"accepted": True, "buffered": 2}).encode("utf-8")),
        (503, b"unavailable"),
    ]

    def transport(*_args: object) -> tuple[int, bytes]:
        return responses.pop(0)

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    ok_ack = client.post_transcript({"conv_id": "s1", "harness": "hermes", "seq": 1, "turns": []})
    assert ok_ack == {"ok": True, "status": 200, "accepted": True, "buffered": 2}

    err_ack = client.post_transcript({"conv_id": "s1", "harness": "hermes", "seq": 2, "turns": []})
    assert err_ack == {"ok": False, "status": 503, "accepted": False}
