"""Tests for the v2 Hermes slash commands (`/librarian-private`)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from librarian import register
from librarian.commands import register_commands
from tests.test_sync_turn import _make_recording_provider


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


def test_registers_only_librarian_private() -> None:
    ctx = _RecorderCtx()
    register_commands(ctx)
    assert sorted(ctx.commands) == ["librarian-private"]


def test_toggle_needs_an_explicit_session() -> None:
    ctx = _RecorderCtx()
    register_commands(ctx)
    handler = ctx.commands["librarian-private"]["handler"]
    assert "not changed" in handler("")
    assert "Usage" in handler("off")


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
    assert sorted(gen_ctx.commands) == ["librarian-private"]


def test_native_privacy_dispatch_and_capture(tmp_path: Path) -> None:
    for allowed in (True, False):
        ctx = _RecorderCtx()
        provider, sent = _make_recording_provider(tmp_path, allow_private_mode=allowed)
        register_commands(ctx, provider)
        handler = ctx.commands["librarian-private"]["handler"]

        def invoke(handler: Any = handler) -> str:
            return handler("", session_id="hermes-sess-100")

        if not allowed:
            assert "not allowed" in invoke()
            continue
        assert "now ON" in invoke()
        provider.sync_turn(
            "private question", "hidden reply", usage={"model": "test", "input_tokens": 4}
        )
        assert sent[0]["payload"]["is_private"] is True
        assert "hidden reply" not in sent[0]["raw"]
        assert "now OFF" in invoke()
        provider.sync_turn("visible", "public", ts="2099-01-01T00:00:00Z")
        assert "visible" in sent[1]["raw"]
