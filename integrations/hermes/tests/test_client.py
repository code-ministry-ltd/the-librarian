"""Tests for the v2 Hermes HTTP client (MCP tools, Bearer primer, shelf policy, security guards)."""

from __future__ import annotations

import io
import json
from typing import Any

import pytest

from librarian.client import (
    _MAX_RESPONSE_BYTES,
    LibrarianClient,
    LibrarianClientError,
    _NoRedirect,
    _read_capped,
)
from tests._helpers import ENDPOINT, TOKEN, rpc_text_body, server_down_transport


def test_rejects_non_http_schemes_and_embedded_credentials() -> None:
    with pytest.raises(ValueError, match="http"):
        LibrarianClient("file:///etc/passwd", TOKEN)
    with pytest.raises(ValueError, match="credentials"):
        LibrarianClient("https://user:pass@librarian.example.com/mcp", TOKEN)


def test_no_redirect_handler_refuses_all_3xx() -> None:
    handler = _NoRedirect()
    assert handler.redirect_request(None, None, 302, "Found", {}, "https://evil.test/steal") is None


def test_read_capped_accepts_within_limit_and_rejects_oversized_response() -> None:
    ok_buf = io.BytesIO(b"hello")
    assert _read_capped(ok_buf) == b"hello"

    oversized = io.BytesIO(b"a" * (_MAX_RESPONSE_BYTES + 1))
    with pytest.raises(OSError, match="size cap"):
        _read_capped(oversized)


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


def test_fetch_primer_maps_http_and_invalid_utf8_errors() -> None:
    http_client = LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (502, b"bad gateway"))
    with pytest.raises(LibrarianClientError) as http_err:
        http_client.fetch_primer()
    assert http_err.value.kind == "http"
    assert http_err.value.status == 502

    bad_utf8 = LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (200, b"\xff\xfe"))
    with pytest.raises(LibrarianClientError) as utf_err:
        bad_utf8.fetch_primer()
    assert utf_err.value.kind == "malformed"


def test_call_tool_maps_timeout_http_rpc_and_malformed_json_errors() -> None:
    def timeout_transport(*_args: object) -> tuple[int, bytes]:
        raise TimeoutError("timed out")

    with pytest.raises(LibrarianClientError) as t_err:
        LibrarianClient(ENDPOINT, TOKEN, transport=timeout_transport).call_tool("list_sessions", {})
    assert t_err.value.kind == "timeout"

    with pytest.raises(LibrarianClientError) as http_err:
        LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (401, b"denied")).call_tool(
            "list_sessions", {}
        )
    assert http_err.value.kind == "http"
    assert http_err.value.status == 401

    rpc_body = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "error": {"code": -32602, "message": "x" * 400}}
    ).encode("utf-8")
    with pytest.raises(LibrarianClientError) as rpc_err:
        LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (200, rpc_body)).call_tool(
            "list_sessions", {}
        )
    assert rpc_err.value.kind == "rpc"
    assert len(str(rpc_err.value)) < 260

    with pytest.raises(LibrarianClientError) as bad_json:
        LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (200, b"{not json")).call_tool(
            "list_sessions", {}
        )
    assert bad_json.value.kind == "malformed"

    with pytest.raises(LibrarianClientError) as no_text:
        LibrarianClient(
            ENDPOINT, TOKEN, transport=lambda *_: (200, b'{"jsonrpc":"2.0","result":{}}')
        ).call_tool("list_sessions", {})
    assert no_text.value.kind == "malformed"


def test_fetch_shelf_policy_sends_bearer_and_reads_org_policy() -> None:
    seen: list[dict[str, Any]] = []

    def transport(
        method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        seen.append({"url": url, "headers": headers})
        payload = {"shelf": {"kind": "org", "name": "Acme"}, "allow_private_mode": False}
        return 200, json.dumps(payload).encode("utf-8")

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    info = client.fetch_shelf_policy()
    assert info == {"reachable": True, "allow_private_mode": False, "org_name": "Acme"}
    assert seen[0]["url"] == "https://librarian.example.com/shelf/policy"
    assert seen[0]["headers"]["Authorization"] == f"Bearer {TOKEN}"


def test_fetch_shelf_policy_fails_soft_on_network_error_and_404() -> None:
    unknown = {"reachable": False, "allow_private_mode": True, "org_name": None}
    assert (
        LibrarianClient(ENDPOINT, TOKEN, transport=server_down_transport).fetch_shelf_policy()
        == unknown
    )
    not_found = LibrarianClient(ENDPOINT, TOKEN, transport=lambda *_: (404, b"{}"))
    assert not_found.fetch_shelf_policy() == unknown


def test_errors_strip_query_string_and_never_leak_bearer_token() -> None:
    def failing_transport(*_args: object) -> tuple[int, bytes]:
        raise OSError(f"boom Bearer {TOKEN}")

    endpoint_with_query = f"{ENDPOINT}?secret_param=topsecret"
    client = LibrarianClient(endpoint_with_query, TOKEN, transport=failing_transport)
    with pytest.raises(LibrarianClientError) as exc_info:
        client.call_tool("list_sessions", {})
    assert exc_info.value.kind == "network"
    assert TOKEN not in str(exc_info.value)
    assert "topsecret" not in str(exc_info.value)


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


def test_large_reply_requires_final_commit_ack() -> None:
    parts = []

    def transport(*args: object) -> tuple[int, bytes]:
        part = json.loads(bytes(args[2]))
        parts.append(part["chunk"])
        if part["index"] + 1 < part["total"]:
            return 200, b'{"pending":true}'
        return 200, b'{"sessionId":"s"}'

    client = LibrarianClient(ENDPOINT, TOKEN, transport=transport)
    payload = {"conv_id": "s", "turns": [{"text": "x" * 260000}]}
    assert client.post_transcript(payload)["ok"]
    assert len(parts) == 2
    assert json.loads("".join(parts)) == payload
