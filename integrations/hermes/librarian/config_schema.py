"""Declarative dashboard config panel schema for The Librarian memory provider.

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
            description="Librarian HTTP MCP endpoint URL.",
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
            key="agent_id",
            label="Agent ID",
            kind=KIND_TEXT,
            description="Canonical agent ID (optional if the token is agent-bound server-side).",
            placeholder="hermes",
            group="Scoping",
        ),
        ProviderField(
            key="project_key",
            label="Default Project Key",
            kind=KIND_TEXT,
            description=(
                "Default project scope injected into handoff calls (memories are project-less)."
            ),
            placeholder="my-project",
            group="Scoping",
        ),
        ProviderField(
            key="auto_save",
            label="Auto-Capture Turns",
            kind=KIND_BOOL,
            default="true",
            description=(
                "Automatically ship completed turns to POST /transcript for memory curation."
            ),
            group="Behavior",
        ),
        ProviderField(
            key="journal",
            label="Inject Journal Window",
            kind=KIND_BOOL,
            default="true",
            description=(
                "Include the recent conversation journal window in the system prompt at "
                "session start."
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
