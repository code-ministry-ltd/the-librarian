---
title: OpenAI Codex
description: Connect OpenAI Codex CLI to The Librarian 2.0 (Streamable HTTP MCP, token_count analytics, and client-redacted capture).
---

Codex connects to The Librarian 2.0 via `[mcp_servers.librarian]` in `~/.codex/config.toml` and captures rollout JSONL transcripts, OpenAI `token_count` telemetry (including cached input and reasoning tokens), tool breadcrumbs, and `context_compacted` markers.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli install --harnesses codex
```

The installer upserts `[mcp_servers.librarian]` and `[mcp_servers.librarian.http_headers]` (`Authorization` and `X-Librarian-Harness: codex`) in `~/.codex/config.toml` without disturbing other MCP entries.

## What gets captured

- User prompts, assistant output, failure-aware tool breadcrumbs, and `context_compacted` markers.
- OpenAI `last_token_usage` deltas (`input_uncached = input_tokens - cached_input_tokens`, `cache_read`, `output`, `reasoning`) attributed to the active model from `turn_context` / `session_meta`.
- Client-side secret redaction, `.librarianignore`, and client-side private-mode stripping (`[librarian:private=on|off]`).

## Backfill existing rollouts

```sh
librarian import --harness codex
```
