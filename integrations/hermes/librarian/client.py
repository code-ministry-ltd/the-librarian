"""Minimal HTTP client for The Librarian 2.0 server (MCP tools, primer, capture, shelf policy).

The Librarian's ``/mcp`` is **stateless** JSON-RPC 2.0 over Streamable HTTP:
no ``initialize`` handshake and no session id are required — a ``tools/call``
can be POSTed directly with a Bearer token and ``X-Librarian-Harness: hermes``.

The v2 primer lives at ``GET /primer.md`` and authenticates via Bearer token so
per-user Global ``AGENTS.md`` addenda can be appended. ``GET /shelf/policy`` also
authenticates via Bearer token, so an org member gets their org's
``allow_private_mode`` policy.

Dependency-light: stdlib ``urllib`` only. The bearer token is sent in the
``Authorization`` header only and is NEVER included in URLs, error messages, or
reprs. Redirects are never followed. Response bodies are size-capped.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Literal, Protocol

_MAX_RESPONSE_BYTES = 8 * 1024 * 1024

ClientErrorKind = Literal["network", "timeout", "http", "rpc", "malformed"]


class LibrarianClientError(Exception):
    """A Librarian call failed. Carries a typed ``kind`` so callers can
    fail-soft (log + degrade) without leaking the token."""

    def __init__(self, kind: ClientErrorKind, message: str, *, status: int | None = None) -> None:
        super().__init__(message)
        self.kind: ClientErrorKind = kind
        self.status: int | None = status


class Transport(Protocol):
    def __call__(
        self, method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
    ) -> tuple[int, bytes]:
        """Send the request and return ``(status, body)``. Raise ``TimeoutError``
        on timeout and ``OSError`` on a network failure."""
        ...


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse to follow 3xx so urllib can never carry Authorization cross-origin."""

    def redirect_request(self, *args: object, **kwargs: object) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def _read_capped(fp: object) -> bytes:
    raw: bytes = fp.read(_MAX_RESPONSE_BYTES + 1)  # type: ignore[attr-defined]
    if len(raw) > _MAX_RESPONSE_BYTES:
        raise OSError("Librarian response exceeded the size cap")
    return raw


def _urllib_transport(
    method: str, url: str, body: bytes | None, headers: dict[str, str], timeout_s: float
) -> tuple[int, bytes]:
    # noqa: S310 — scheme allowlisted in LibrarianClient.__init__ (http/https only)
    request = urllib.request.Request(url, data=body, headers=headers, method=method)  # noqa: S310
    try:
        with _OPENER.open(request, timeout=timeout_s) as response:
            return response.status, _read_capped(response)
    except urllib.error.HTTPError as err:
        return err.code, _read_capped(err)
    except TimeoutError:
        raise
    except urllib.error.URLError as err:
        if isinstance(err.reason, TimeoutError):
            raise TimeoutError(str(err.reason)) from err
        raise OSError(str(err.reason)) from err


class LibrarianClient:
    def __init__(
        self,
        endpoint: str,
        token: str,
        *,
        timeout_ms: int = 15000,
        transport: Transport | None = None,
    ) -> None:
        split = urllib.parse.urlsplit(endpoint)
        if split.scheme not in ("https", "http"):
            raise ValueError(f"Librarian endpoint must be http(s), got {split.scheme!r}")
        if split.username or split.password:
            raise ValueError(
                "Librarian endpoint must not embed credentials; authenticate with the token instead"
            )
        self._endpoint = endpoint
        self._safe_endpoint = f"{split.scheme}://{split.netloc}{split.path}"
        self._token = token
        self._timeout_s = timeout_ms / 1000
        self._transport: Transport = transport or _urllib_transport

    def call_tool(self, name: str, arguments: dict[str, object]) -> str:
        """Call a Librarian MCP tool and return its text content."""
        body = json.dumps(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            }
        ).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {self._token}",
            "X-Librarian-Harness": "hermes",
        }

        status, raw = self._send(name, "POST", self._endpoint, body, headers)

        if status != 200:
            raise LibrarianClientError("http", f"{name} returned HTTP {status}", status=status)

        try:
            payload = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError) as err:
            raise LibrarianClientError("malformed", f"{name} returned non-JSON") from err

        if isinstance(payload, dict) and "error" in payload:
            rpc = payload["error"]
            code = rpc.get("code") if isinstance(rpc, dict) else None
            raw_msg = rpc.get("message", "") if isinstance(rpc, dict) else ""
            msg = str(raw_msg)[:200]
            raise LibrarianClientError("rpc", f"{name} failed: {msg} (code {code})")

        text = _extract_text(payload)
        if text is None:
            raise LibrarianClientError("malformed", f"{name} response had no text content")
        return text

    def transcript_url(self) -> str:
        return urllib.parse.urljoin(self._endpoint, "/transcript")

    def post_transcript(self, payload: dict[str, object]) -> dict[str, object]:
        """POST a per-turn v2 delta (or anonymous private usage delta) to ``/transcript``."""
        body = json.dumps(payload).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Authorization": f"Bearer {self._token}",
        }
        turns = payload.get("turns")
        usage = payload.get("usage")
        if (
            len(body) > 1900000
            or (
                isinstance(turns, list)
                and (
                    len(turns) > 500
                    or any(
                        isinstance(t, dict) and len(str(t.get("text", ""))) > 256000 for t in turns
                    )
                )
            )
            or (isinstance(usage, list) and len(usage) > 500)
        ):
            # json.dumps defaults to ASCII. Every slice fits the UTF-16 wire bound.
            total = (len(body) + 249999) // 250000
            if total > 128:
                return {"ok": False, "accepted": False, "status": 413}
            upload = str(uuid.uuid4())
            for index in range(total):
                part = {
                    "upload": upload,
                    "index": index,
                    "total": total,
                    "session": payload.get("conv_id"),
                    "chunk": body[index * 250000 : (index + 1) * 250000].decode("ascii"),
                }
                status, raw = self._send(
                    "transcript", "POST", self.transcript_url(), json.dumps(part).encode(), headers
                )
                final = index + 1 == total
                try:
                    response = json.loads(raw)
                except (json.JSONDecodeError, UnicodeDecodeError):
                    response = None
                if not (
                    200 <= status < 300
                    and isinstance(response, dict)
                    and ("sessionId" in response if final else response.get("pending") is True)
                ):
                    return {"ok": False, "accepted": False, "status": status}
            return {"ok": True, "accepted": True, "status": status}
        status, raw = self._send("transcript", "POST", self.transcript_url(), body, headers)
        ok = 200 <= status < 300
        ack: dict[str, object] = {"ok": ok, "status": status, "accepted": ok}
        if not ok:
            return ack
        try:
            parsed = json.loads(raw)
        except (json.JSONDecodeError, UnicodeDecodeError):
            return ack
        if isinstance(parsed, dict):
            if isinstance(parsed.get("accepted"), bool):
                ack["accepted"] = parsed["accepted"]
            if isinstance(parsed.get("buffered"), int):
                ack["buffered"] = parsed["buffered"]
        return ack

    def primer_url(self) -> str:
        return urllib.parse.urljoin(self._endpoint, "/primer.md")

    def fetch_primer(self) -> str:
        """Fetch the v2 primer (``GET /primer.md``) with Bearer auth so any
        per-user Global AGENTS.md addendum is included. Raises
        :class:`LibrarianClientError` on failure (callers fail-soft)."""
        headers = {
            "Accept": "text/markdown, text/plain",
            "Authorization": f"Bearer {self._token}",
        }
        status, raw = self._send("primer", "GET", self.primer_url(), None, headers)
        if status != 200:
            raise LibrarianClientError("http", f"primer returned HTTP {status}", status=status)
        try:
            return raw.decode("utf-8")
        except UnicodeDecodeError as err:
            raise LibrarianClientError("malformed", "primer was not valid UTF-8") from err

    def fetch_shelf_policy(self) -> dict[str, object]:
        """Read this account's shelf policy from the authenticated ``GET /shelf/policy``
        (the server resolves the shelf from the token, so an org member gets their org's
        ``allow_private_mode``). Never raises; ``reachable: False`` means "unknown"."""
        default: dict[str, object] = {
            "reachable": False,
            "allow_private_mode": True,
            "org_name": None,
        }
        try:
            url = urllib.parse.urljoin(self._endpoint, "/shelf/policy")
            headers = {"Accept": "application/json", "Authorization": f"Bearer {self._token}"}
            status, raw = self._send("shelf policy", "GET", url, None, headers)
            if status != 200:
                return default
            parsed = json.loads(raw)
        except (LibrarianClientError, ValueError):
            return default
        if not isinstance(parsed, dict):
            return default
        shelf = parsed.get("shelf")
        name = shelf.get("name") if isinstance(shelf, dict) else None
        return {
            "reachable": True,
            "allow_private_mode": parsed.get("allow_private_mode") is not False,
            "org_name": name if isinstance(name, str) and name else None,
        }

    def _send(
        self, what: str, method: str, url: str, body: bytes | None, headers: dict[str, str]
    ) -> tuple[int, bytes]:
        try:
            return self._transport(method, url, body, headers, self._timeout_s)
        except TimeoutError as err:
            raise LibrarianClientError(
                "timeout", f"{what} timed out after {self._timeout_s}s"
            ) from err
        except OSError as err:
            raise LibrarianClientError(
                "network", f"{what} could not reach the Librarian at {self._safe_endpoint}"
            ) from err


def _extract_text(payload: object) -> str | None:
    """Pull ``result.content[0].text`` from an MCP tool response, or None."""
    if not isinstance(payload, dict):
        return None
    result = payload.get("result")
    if not isinstance(result, dict):
        return None
    content = result.get("content")
    if not isinstance(content, list) or not content:
        return None
    first = content[0]
    if not isinstance(first, dict):
        return None
    text = first.get("text")
    return text if isinstance(text, str) else None
