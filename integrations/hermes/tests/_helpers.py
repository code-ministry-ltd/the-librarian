"""Shared test doubles for The Librarian 2.0 Hermes plugin tests."""

from __future__ import annotations

import json

from librarian.client import LibrarianClientError

ENDPOINT = "https://librarian.example.com/mcp"
TOKEN = "-".join(["hermes", "test", "val", "99"])
PRIMER = (
    "# The Librarian\n\nUse `search_sessions`, `list_sessions`, `read_session`, "
    "and `query_sessions` to retrieve past work.\n"
)


class FakeClient:
    """Provider-boundary fake: canned responses per tool, optional failures."""

    def __init__(
        self,
        responses: dict[str, str] | None = None,
        fail: set[str] | None = None,
        primer: str = PRIMER,
        primer_fail: bool = False,
        allow_private_mode: bool = True,
        healthz_reachable: bool = True,
        org_name: str | None = None,
    ) -> None:
        self.calls: list[tuple[str, dict[str, object]]] = []
        self.primer_fetches = 0
        self.primer_fail = primer_fail
        self.allow_private_mode = allow_private_mode
        self.healthz_reachable = healthz_reachable
        self.org_name = org_name
        self.posted: list[dict[str, object]] = []
        self._responses = responses or {}
        self._fail = fail or set()
        self._primer = primer

    def call_tool(self, name: str, arguments: dict[str, object]) -> str:
        self.calls.append((name, dict(arguments)))
        if name in self._fail:
            raise LibrarianClientError("network", f"{name} failed")
        return self._responses.get(name, "")

    def fetch_primer(self) -> str:
        self.primer_fetches += 1
        if self.primer_fail:
            raise LibrarianClientError("network", "primer could not reach the Librarian")
        return self._primer

    def fetch_shelf_policy(self) -> dict[str, object]:
        return {
            "reachable": self.healthz_reachable,
            "allow_private_mode": self.allow_private_mode,
            "org_name": self.org_name,
        }

    def post_transcript(self, payload: dict[str, object]) -> dict[str, object]:
        self.posted.append(payload)
        return {"ok": True, "status": 200, "accepted": True}


def rpc_text_body(text: str) -> bytes:
    """A successful MCP tools/call response body."""
    return json.dumps(
        {"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": text}]}}
    ).encode("utf-8")


def server_down_transport(*_args: object) -> tuple[int, bytes]:
    """Transport that behaves like a dead server (connection refused)."""
    raise OSError("connection refused")
