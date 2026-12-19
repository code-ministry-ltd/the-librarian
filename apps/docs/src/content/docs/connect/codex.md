---
title: OpenAI Codex
description: Connect OpenAI Codex CLI to The Librarian 2.0 (Streamable HTTP MCP, token_count analytics, and client-redacted capture).
---

Codex connects to The Librarian 2.0 via `[mcp_servers.librarian]` in `~/.codex/config.toml` and captures rollout JSONL transcripts, OpenAI `token_count` telemetry (including cached input and reasoning tokens), tool breadcrumbs, and `context_compacted` markers.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@stable install --harnesses codex
```

The installer enables `[features] codex_hooks = true` and upserts `[mcp_servers.librarian]` + `[mcp_servers.librarian.http_headers]` (`Authorization` and `X-Librarian-Harness: codex`) in `~/.codex/config.toml` without disturbing other MCP entries.

The installer merges capture commands into `~/.codex/hooks.json`. Restart Codex, inspect the new commands and approve trusted hooks when prompted. To disable capture, remove only the commands pointing into `the-librarian/codex-hooks` and restart Codex. Run `librarian doctor` to check the capture files. Use a fresh test session to confirm delivery.

If Codex already uses Librarian 1.x, the installer keeps its connection and hooks. Add `--switch-codex` to the 2.0 install command when you want to move Codex to 2.0.

## What gets captured

- User prompts, assistant output, failure-aware tool breadcrumbs, and `context_compacted` markers.
- OpenAI `last_token_usage` deltas (`input_uncached = input_tokens - cached_input_tokens`, `cache_read`, `output`, `reasoning`) attributed to the active model from `turn_context` / `session_meta`.
- Client-side secret redaction, `.librarianignore`, and client-side private-mode stripping (`!librarian private`).

## Backfill existing rollouts

```sh
librarian import --harness codex
```

## Session controls

Use `!librarian private` to toggle [privacy](/guides/private-mode/) for this session. To continue a past conversation, ask “Continue a session from The Librarian.”
