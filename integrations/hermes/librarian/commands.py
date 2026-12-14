"""Hermes in-session slash commands for The Librarian 2.0 (`/continue`, `/toggle-private`).

Aligned with the sacred cross-harness contract (AGENTS.md §6) and all other
integrations. Mounted via ``ctx.register_command`` when loaded under Hermes's
general plugin loader; no-op under the memory-provider loader.
"""

from __future__ import annotations

from typing import Any

from .privacy import PRIVATE_MODE_REFUSAL, PRIVATE_OFF, PRIVATE_ON

_CONTINUE_PROMPT = (
    'Call `list_sessions` with `limit: 10` and `sort: "newest"` (or filter by the user\'s hint), '
    "present a numbered list with title/summary, harness, project, machine, date, and turn count "
    "— never auto-select unless unambiguous — then call `read_session` with "
    '`{ "reads": [{ "session_id": "<chosen>", "mode": "resume" }] }` and summarize where '
    "the work left off."
)

_TOGGLE_ON = (
    f"Private mode is ON. `{PRIVATE_ON}` — capture hooks strip all prose, tool calls, "
    "project names, and real session IDs client-side before upload (anonymous token counts "
    "continue unless an organisation admin disables private mode). Read-only search tools "
    "(`list_sessions`, `search_sessions`, `read_session`, `query_sessions`) remain available; "
    "note that search queries reach the Librarian server's request logs. Remain in this state "
    "until explicitly toggled off."
)

_TOGGLE_OFF = (
    f"Private mode is OFF. `{PRIVATE_OFF}` — normal automatic transcript capture resumed "
    "forward-only."
)


def register_commands(ctx: Any) -> None:
    """Register `/continue` and `/toggle-private` when *ctx* supports ``register_command``."""
    register = getattr(ctx, "register_command", None)
    if register is None:
        return

    def continue_session(raw_args: str = "") -> str:
        hint = raw_args.strip()
        return f"{_CONTINUE_PROMPT}\n\nUser input: {hint}" if hint else _CONTINUE_PROMPT

    def toggle_private(_raw_args: str = "") -> str:
        return (
            "Toggle in-conversation private mode. If the session context says private mode is "
            "disabled (by your organisation or on this machine), do not emit any marker; reply "
            "exactly with the refusal given there (for an organisation shelf: "
            f'"{PRIVATE_MODE_REFUSAL}"). Otherwise scan for the most recent '
            "`[librarian:private=on|off]` marker and emit the inverse. If ON: emit "
            f"`{_TOGGLE_OFF}`. If OFF or no marker: emit `{_TOGGLE_ON}`."
        )

    commands = (
        (
            "continue",
            continue_session,
            "Pick up a recent session from this or another harness via read_session(mode=resume)",
            "[session_id or hint]",
        ),
        (
            "toggle-private",
            toggle_private,
            "Toggle in-conversation Librarian private mode (client-side stripping)",
            "",
        ),
    )
    for name, handler, description, args_hint in commands:
        register(name, handler, description=description, args_hint=args_hint)
