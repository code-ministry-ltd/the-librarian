"""Native Hermes commands. Never send the command or its result to the model."""

from typing import Any

from .provider import LibrarianProvider


def register_commands(ctx: Any, provider: LibrarianProvider | None = None) -> None:
    provider = provider or LibrarianProvider()
    register = getattr(ctx, "register_command", None)
    if register is None:
        return

    def toggle(raw_args: str = "", *, session_id: str = "") -> str:
        if raw_args.strip():
            return "Usage: /librarian-private"
        if not session_id:
            return "The Librarian could not identify this session. Privacy was not changed."
        try:
            return provider.toggle_session_privacy(session_id)
        except Exception:
            return "The Librarian could not change privacy for this session."

    register(
        "librarian-private",
        toggle,
        description="Toggle Librarian privacy for this session",
        args_hint="",
    )
