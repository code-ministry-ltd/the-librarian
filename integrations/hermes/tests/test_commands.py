"""Tests for the v2 Hermes slash commands (`/continue` and `/toggle-private`)."""

from __future__ import annotations

from typing import Any

from librarian import register
from librarian.commands import register_commands
from librarian.privacy import PRIVATE_OFF, PRIVATE_ON


class _RecorderCtx:
    def __init__(self, *, with_commands: bool = True, with_memory: bool = True) -> None:
        self.commands: dict[str, dict[str, Any]] = {}
        self.providers: list[Any] = []
        if not with_commands:
            del self.register_command
        if not with_memory:
            del self.register_memory_provider

    def register_command(
        self,
        name: str,
        handler: Any,
        *,
        description: str = "",
        args_hint: str = "",
    ) -> None:
        self.commands[name] = {
            "handler": handler,
            "description": description,
            "args_hint": args_hint,
        }

    def register_memory_provider(self, provider: Any) -> None:
        self.providers.append(provider)


def test_registers_only_continue_and_toggle_private() -> None:
    ctx = _RecorderCtx()
    register_commands(ctx)
    assert sorted(ctx.commands) == ["continue", "toggle-private"]


def test_continue_command_guides_list_sessions_and_read_session_resume() -> None:
    ctx = _RecorderCtx()
    register_commands(ctx)
    handler = ctx.commands["continue"]["handler"]

    base = handler("")
    assert "list_sessions" in base
    assert "read_session" in base
    assert '"mode": "resume"' in base

    with_hint = handler("billing worker")
    assert "User input: billing worker" in with_hint


def test_toggle_private_command_references_v2_client_side_markers() -> None:
    ctx = _RecorderCtx()
    register_commands(ctx)
    text = ctx.commands["toggle-private"]["handler"]("")
    assert PRIVATE_ON in text
    assert PRIVATE_OFF in text
    assert "client-side" in text
    assert "flag_memory" not in text
    assert "store_handoff" not in text


def test_register_guards_both_hermes_loaders() -> None:
    class _MemoryOnlyCtx:
        def __init__(self) -> None:
            self.providers: list[Any] = []

        def register_memory_provider(self, provider: Any) -> None:
            self.providers.append(provider)

    class _GeneralOnlyCtx:
        def __init__(self) -> None:
            self.commands: list[str] = []

        def register_command(self, name: str, *_args: Any, **_kwargs: Any) -> None:
            self.commands.append(name)

    mem_ctx = _MemoryOnlyCtx()
    register(mem_ctx)
    assert len(mem_ctx.providers) == 1

    gen_ctx = _GeneralOnlyCtx()
    register(gen_ctx)
    assert sorted(gen_ctx.commands) == ["continue", "toggle-private"]
