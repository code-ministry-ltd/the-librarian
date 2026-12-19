"""Hermes Agent Memory Provider plugin backed by The Librarian 2.0.

The Hermes entry point is :func:`register`. Hermes calls it under TWO loaders,
each with a different context surface (see ``hermes_cli/plugins.py`` and
``plugins/memory/__init__.py`` in NousResearch/hermes-agent):

- the **memory-provider loader** (``plugins/memory/<name>/`` + the
  ``memory.provider`` config key, or ``hermes memory setup``) — its context
  has ``register_memory_provider`` but no-ops hooks/commands;
- the **general plugin loader** (``hermes plugins enable librarian``) — its
  ``PluginContext`` has ``register_command`` but NO
  ``register_memory_provider``.

So ``register`` guards every call: each loader wires the parts it supports.
"""

from __future__ import annotations

import logging
from typing import Any

# NOTE: submodule imports stay inside register() so bare imports of __init__.py
# without a package context remain clean.

__version__ = "2.0.0-beta.3"  # x-release-please-version

__all__ = ["__version__", "register"]

_logger = logging.getLogger("the_librarian_hermes_plugin")
_LEVELS = {"info": logging.INFO, "warn": logging.WARNING, "error": logging.ERROR}


def _log(level: str, message: str) -> None:
    _logger.log(_LEVELS.get(level, logging.INFO), message)


def register(ctx: Any) -> None:
    """Hermes plugin entry point — wires whatever the calling loader supports."""
    from .commands import register_commands
    from .provider import LibrarianProvider

    provider = LibrarianProvider(logger=_log)
    if hasattr(ctx, "register_memory_provider"):
        ctx.register_memory_provider(provider)
    register_commands(ctx, provider)  # no-op if ctx has no register_command
