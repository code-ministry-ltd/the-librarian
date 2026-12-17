"""Auto-capture pure transforms (no IO, no network) for The Librarian 2.0 Hermes plugin.

Maps Hermes ``sync_turn`` exchanges (user + optional tool breadcrumbs + assistant
+ optional token usage) into client-redacted v2 ``/transcript`` deltas with:
- explicit deterministic ``turn.seq`` for idempotent retries
- minimal failure-aware tool breadcrumbs
- client-side secret redaction
- client-side private-mode stripping (prose/tools/project/real session_id dropped;
  anonymous SHA-256 ``priv:<32hex>`` token usage shipped unless disabled by org policy)
"""

from __future__ import annotations

import json
import re
from typing import Any

from .privacy import (
    PRIVATE_OFF,
    PRIVATE_ON,
    anonymous_usage_id,
    format_tool_breadcrumb,
    redact_secrets,
)

HARNESS = "hermes"

__all__ = [
    "HARNESS",
    "PRIVATE_OFF",
    "PRIVATE_ON",
    "build_v2_deltas",
    "extract_usage_events",
    "filter_private_exchange",
    "filter_private_turns",
    "turn_pair_to_turns",
]


def _coerce_text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _visible(value: Any) -> str:
    if isinstance(value, list):
        return "\n".join(
            _coerce_text(b.get("text"))
            for b in value
            if isinstance(b, dict) and b.get("type") in ("text", "input_text", "output_text")
        ).strip()
    return _coerce_text(value)


def message_turns(messages: list[Any], ts: str | None) -> list[dict[str, Any]]:
    """Only the current exchange belongs to this sync_turn callback."""
    start = next(
        (
            i
            for i in reversed(range(len(messages)))
            if isinstance(messages[i], dict) and messages[i].get("role") == "user"
        ),
        None,
    )
    if start is None:
        return []
    turns = []
    pending: dict[str, str] = {}
    for m in messages[start:]:
        if not isinstance(m, dict):
            continue
        role = m.get("role")
        if role in ("user", "assistant"):
            text = _visible(m.get("content"))
            if text:
                turns.append({"role": role, "text": text})
            if role == "assistant" and isinstance(m.get("tool_calls"), list):
                for call in m["tool_calls"]:
                    if isinstance(call, dict) and isinstance(call.get("id"), str):
                        fn = (
                            call.get("function") if isinstance(call.get("function"), dict) else call
                        )
                        pending[call["id"]] = str(fn.get("name") or "tool")
        elif role == "tool":
            name = pending.pop(str(m.get("tool_call_id")), "tool")
            data = m.get("content")
            if isinstance(data, str):
                try:
                    data = json.loads(data)
                except ValueError:
                    data = None
            if not isinstance(data, dict):
                data = {}
            code = data.get("exit_code")
            error = data.get("error") or m.get("is_error")
            known = bool(error) or type(code) is int or isinstance(data.get("success"), bool)
            crumb = format_tool_breadcrumb(
                name,
                ok=not error and data.get("success") is not False,
                exit_code=code if type(code) is int else None,
                error=str(error),
                stderr=data.get("stderr"),
            )
            if not known:
                crumb.pop("tool_ok")
                crumb["text"] = crumb["tool_name"] + "() -> unknown"
            turns.append({"role": "tool", **crumb})
    for name in pending.values():
        safe = format_tool_breadcrumb(name)["tool_name"]
        turns.append({"role": "tool", "tool_name": safe, "text": safe + "() -> unknown"})
    if ts:
        for t in turns:
            t["ts"] = ts
    return turns


def _control(t: dict[str, Any]) -> bool | None:
    if t.get("role") not in ("user", "assistant"):
        return None
    text = str(t.get("text", "")).strip()
    if PRIVATE_ON in text:
        return True
    if text in (PRIVATE_OFF, f"Back on record {PRIVATE_OFF}") or re.fullmatch(
        r"(?:Private mode (?:→|is) OFF[.!]?|Back on the record)\s+"
        r"(`?)\[librarian:private=off\]\1"
        r"(?: — normal automatic transcript capture resumed forward-only\.)?",
        text,
        re.IGNORECASE,
    ):
        return False
    return None


def _non_neg_int(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)) and value >= 0:
        return int(value)
    return 0


def turn_pair_to_turns(
    user_content: Any,
    assistant_content: Any,
    *,
    ts: str | None = None,
    tool_calls: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Map one completed turn (user + optional tool calls + assistant) to ordered
    v2 turn dicts."""
    turns: list[dict[str, Any]] = []
    user_text = _coerce_text(user_content)
    if user_text:
        t: dict[str, Any] = {"role": "user", "text": user_text}
        if ts:
            t["ts"] = ts
        turns.append(t)

    if isinstance(tool_calls, list):
        for raw in tool_calls:
            if not isinstance(raw, dict):
                continue
            raw_exit = raw.get("exit_code")
            exit_code = (
                raw_exit if isinstance(raw_exit, int) and not isinstance(raw_exit, bool) else None
            )
            bc = format_tool_breadcrumb(
                str(raw.get("name") or raw.get("tool_name") or "tool"),
                raw.get("args", raw.get("arguments", raw.get("input"))),
                ok=bool(raw.get("ok", not raw.get("is_error") and not raw.get("error"))),
                exit_code=exit_code,
                stdout=raw.get("stdout") if isinstance(raw.get("stdout"), str) else None,
                stderr=raw.get("stderr") if isinstance(raw.get("stderr"), str) else None,
                error=raw.get("error") if isinstance(raw.get("error"), str) else None,
                output=raw.get("output") if isinstance(raw.get("output"), str) else None,
            )
            t = {
                "role": "tool",
                "text": bc["text"],
                "tool_name": bc["tool_name"],
                "tool_ok": bc["tool_ok"],
            }
            item_ts = raw.get("ts") if isinstance(raw.get("ts"), str) and raw.get("ts") else ts
            if item_ts:
                t["ts"] = item_ts
            turns.append(t)

    assistant_text = _coerce_text(assistant_content)
    if assistant_text:
        t = {"role": "assistant", "text": assistant_text}
        if ts:
            t["ts"] = ts
        turns.append(t)

    return turns


def extract_usage_events(
    raw_usage: Any,
    *,
    conv_id: str,
    seq: int,
    ts: str | None = None,
) -> list[dict[str, Any]]:
    """Normalize optional Hermes usage telemetry (dict or list of dicts) into v2
    ``usage[]`` items with accurate Anthropic/OpenAI/Gemini cache-miss math."""
    if raw_usage is None:
        return []
    entries = raw_usage if isinstance(raw_usage, list) else [raw_usage]
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(entries):
        if not isinstance(item, dict):
            continue
        u = item.get("usage") if isinstance(item.get("usage"), dict) else item
        prompt_details = (
            u.get("prompt_tokens_details")
            if isinstance(u.get("prompt_tokens_details"), dict)
            else {}
        )
        completion_details = (
            u.get("completion_tokens_details")
            if isinstance(u.get("completion_tokens_details"), dict)
            else {}
        )
        cache_read = _non_neg_int(
            u.get("cache_read")
            or u.get("cache_read_input_tokens")
            or u.get("cached_tokens")
            or prompt_details.get("cached_tokens")
            or u.get("cached_content_token_count")
        )
        cache_write = _non_neg_int(
            u.get("cache_write") or u.get("cache_creation_input_tokens") or 0
        )
        if "input_uncached" in u:
            input_uncached = _non_neg_int(u.get("input_uncached"))
        elif "prompt_tokens" in u:
            input_uncached = max(0, _non_neg_int(u.get("prompt_tokens")) - cache_read)
        elif "prompt_token_count" in u:
            input_uncached = max(0, _non_neg_int(u.get("prompt_token_count")) - cache_read)
        else:
            input_uncached = _non_neg_int(u.get("input_tokens") or u.get("input"))
        output = _non_neg_int(
            u.get("output")
            or u.get("output_tokens")
            or u.get("completion_tokens")
            or u.get("candidates_token_count")
        )
        reasoning = _non_neg_int(
            u.get("reasoning")
            or u.get("reasoning_tokens")
            or completion_details.get("reasoning_tokens")
            or u.get("thoughts_token_count")
        )
        if "completion_tokens" in u and "reasoning_tokens" in completion_details:
            reasoning = min(reasoning, output)
            output -= reasoning
        if (
            input_uncached == 0
            and cache_read == 0
            and cache_write == 0
            and output == 0
            and reasoning == 0
        ):
            continue
        model = str(item.get("model") or u.get("model") or "unknown").strip() or "unknown"
        event_id = str(item.get("id") or f"{conv_id}:{seq}:{idx + 1}")
        ev: dict[str, Any] = {
            "id": event_id,
            "model": model,
            "input_uncached": input_uncached,
            "cache_read": cache_read,
            "cache_write": cache_write,
            "output": output,
            "reasoning": reasoning,
        }
        provider = item.get("provider") or u.get("provider")
        if isinstance(provider, str) and provider.strip():
            ev["provider"] = provider.strip()
        cost = item.get("cost_usd", u.get("cost_usd"))
        if isinstance(cost, (int, float)) and not isinstance(cost, bool) and cost >= 0:
            ev["cost_usd"] = float(cost)
        ev_ts = item.get("ts") or u.get("ts") or ts
        if isinstance(ev_ts, str) and ev_ts:
            ev["ts"] = ev_ts
        out.append(ev)
    return out


def filter_private_turns(
    turns: list[dict[str, Any]],
    *,
    start_private: bool,
    allow_private_mode: bool = True,
) -> tuple[list[dict[str, Any]], bool]:
    """Forward-only private-span filter with client-side secret redaction."""
    if not allow_private_mode:
        redacted: list[dict[str, Any]] = []
        for turn in turns:
            clean, _ = redact_secrets(str(turn.get("text", "")))
            if clean:
                redacted.append({**turn, "text": clean})
        return redacted, False

    priv = bool(start_private)
    kept: list[dict[str, Any]] = []
    for turn in turns:
        text = str(turn.get("text", ""))
        marker = _control(turn)
        if marker is not None:
            priv = marker
        if priv or marker is not None:
            continue
        clean, _ = redact_secrets(text)
        if clean:
            kept.append({**turn, "text": clean})
    return kept, priv


def filter_private_exchange(
    turns: list[dict[str, Any]],
    *,
    start_private: bool,
    allow_private_mode: bool = True,
    start_turn_seq: int = 0,
    usage: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Exchange-granular v2 filter for Hermes ``sync_turn``.

    - Redacts secrets client-side on every kept turn.
    - Stamps explicit monotonic ``seq`` onto every public turn for idempotent retries.
    - When ``allow_private_mode`` is True and the exchange is private (or carries a
      marker), drops ALL prose/tool turns and routes any ``usage`` events into
      ``private_usage`` with SHA-256 hashed ``priv:<32hex>`` IDs and ``is_private: True``.
    - When ``allow_private_mode`` is False (org compliance), private markers do not
      suppress capture and ``end_private`` stays False.
    """
    usage_list = list(usage or [])
    turn_seq = max(0, int(start_turn_seq))

    if not allow_private_mode:
        kept, _ = filter_private_turns(turns, start_private=False, allow_private_mode=False)
        stamped = _stamp_turn_seqs(kept, turn_seq)
        return {
            "public_turns": stamped,
            "public_usage": usage_list,
            "private_usage": [],
            "end_private": False,
            "end_turn_seq": turn_seq + len(stamped),
        }

    markers = [marker for turn in turns if (marker := _control(turn)) is not None]
    if markers:
        end_private = markers[-1]
        private_usage = [
            {**u, "id": anonymous_usage_id(str(u["id"])), "is_private": True} for u in usage_list
        ]
        return {
            "public_turns": [],
            "public_usage": [],
            "private_usage": private_usage,
            "end_private": end_private,
            "end_turn_seq": turn_seq,
        }

    if start_private:
        private_usage = [
            {**u, "id": anonymous_usage_id(str(u["id"])), "is_private": True} for u in usage_list
        ]
        return {
            "public_turns": [],
            "public_usage": [],
            "private_usage": private_usage,
            "end_private": True,
            "end_turn_seq": turn_seq,
        }

    kept, end_private = filter_private_turns(turns, start_private=False, allow_private_mode=True)
    stamped = _stamp_turn_seqs(kept, turn_seq)
    return {
        "public_turns": stamped,
        "public_usage": usage_list,
        "private_usage": [],
        "end_private": end_private,
        "end_turn_seq": turn_seq + len(stamped),
    }


def _stamp_turn_seqs(turns: list[dict[str, Any]], start_turn_seq: int) -> list[dict[str, Any]]:
    seq = start_turn_seq
    out: list[dict[str, Any]] = []
    for t in turns:
        seq += 1
        out.append({**t, "seq": seq})
    return out


def build_v2_deltas(
    *,
    conv_id: str,
    seq: int,
    public_turns: list[dict[str, Any]],
    public_usage: list[dict[str, Any]] | None = None,
    private_usage: list[dict[str, Any]] | None = None,
    ended: bool = False,
    has_prior_public: bool = False,
    project: str | None = None,
    machine: str | None = None,
) -> dict[str, dict[str, Any] | None]:
    """Assemble up to two v2 ``/transcript`` payloads:

    1. ``public_payload``: standard delta with ``conv_id``, ``harness: "hermes"``,
       ``seq``, client-redacted ``turns[]`` (with explicit ``seq``), optional
       ``usage[]``, ``project``, ``machine``, and ``ended`` (only emitted if
       ``has_prior_public`` or public data exists).
    2. ``private_usage_payload``: anonymous usage-only delta (``is_private: True``,
       ``turns: []``, NO ``conv_id``, NO ``project``).
    """
    pub_usage = list(public_usage or [])
    priv_usage = list(private_usage or [])
    has_public_data = bool(public_turns or pub_usage)

    public_payload: dict[str, Any] | None = None
    if has_public_data or (ended and has_prior_public):
        public_payload = {
            "conv_id": conv_id,
            "harness": HARNESS,
            "seq": seq,
            "turns": public_turns,
        }
        if pub_usage:
            public_payload["usage"] = pub_usage
        if ended:
            public_payload["ended"] = True
        if project:
            public_payload["project"] = project
        if machine:
            public_payload["machine"] = machine

    private_usage_payload: dict[str, Any] | None = None
    if priv_usage:
        private_usage_payload = {
            "harness": HARNESS,
            "is_private": True,
            "turns": [],
            "usage": priv_usage,
        }
        if machine:
            private_usage_payload["machine"] = machine

    return {
        "public_payload": public_payload,
        "private_usage_payload": private_usage_payload,
    }
