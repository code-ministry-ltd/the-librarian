"""Declarative dashboard config panel schema for The Librarian 2.0 memory provider.

Loaded by path by Hermes's web dashboard (``plugins.memory.config_schema``)
without importing the provider runtime. Imports ONLY the pure-data schema
types from ``plugins.memory.config_schema``.
"""

from __future__ import annotations

from plugins.memory.config_schema import (
    KIND_BOOL,
    KIND_NUMBER,
    KIND_SECRET,
    KIND_TEXT,
    STORAGE_PROVIDER,
    ProviderConfigSchema,
    ProviderField,
)

CONFIG_SCHEMA = ProviderConfigSchema(
    name="librarian",
    label="The Librarian",
    storage=STORAGE_PROVIDER,
    docs_url="https://librarian-docs.codeministry.net/connect/hermes/",
    fields=(
        ProviderField(
            key="endpoint",
            label="MCP Endpoint URL",
            kind=KIND_TEXT,
            description="Librarian 2.0 Streamable HTTP MCP endpoint URL.",
            placeholder="https://librarian.example.com/mcp",
            inline=True,
            group="Connection",
        ),
        ProviderField(
            key="token",
            label="Agent Bearer Token",
            kind=KIND_SECRET,
            env_key="LIBRARIAN_AGENT_TOKEN",
            description="Bearer token minted for this agent in The Librarian dashboard.",
            placeholder="lib_...",
            inline=True,
            group="Connection",
        ),
        ProviderField(
            key="machine",
            label="Machine Label",
            kind=KIND_TEXT,
            description=(
                "Optional machine label override (defaults to local hostname). Sent only when "
                "Share Machine and Tool Details is on."
            ),
            placeholder="workstation",
            group="Scoping",
        ),
        ProviderField(
            key="share_metadata",
            label="Share Machine and Tool Details",
            kind=KIND_BOOL,
            default="false",
            description=(
                "Also send the machine label (hostname by default), tool names and outcomes, "
                "and the folder name outside a git repo. Off until you turn it on for this profile."
            ),
            group="Scoping",
        ),
        ProviderField(
            key="auto_save",
            label="Auto-Capture Turns",
            kind=KIND_BOOL,
            default="true",
            description=(
                "Automatically ship client-redacted turns and token usage to POST /transcript."
            ),
            group="Behavior",
        ),
        ProviderField(
            key="timeout_ms",
            label="Request Timeout (ms)",
            kind=KIND_NUMBER,
            default="15000",
            description="Per-call HTTP timeout in milliseconds.",
            placeholder="15000",
            group="Advanced",
        ),
    ),
)
