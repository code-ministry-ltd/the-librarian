---
title: Google Antigravity
description: Connect Google Antigravity to The Librarian 2.0 (Streamable HTTP MCP, Stop capture hook, and fail-closed truncation handling).
---

Google Antigravity connects to The Librarian 2.0 via `mcp_config.json` and the fail-soft capture hook under `integrations/antigravity`, reading `transcript_full.jsonl` (falling back to `transcript.jsonl` with fail-closed privacy protection if any turn content is truncated).

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses antigravity
```

This configures `mcpServers.librarian` in `~/.gemini/antigravity-cli/mcp_config.json` (or `~/.gemini/antigravity/mcp_config.json`) with `Authorization: Bearer <token>` and `X-Librarian-Harness: antigravity`, and writes `/continue` + `/toggle-private` global workflows.

For automatic `Stop` capture, install the hooks from `integrations/antigravity/hooks.json`. They read the server and token from the [settings file](/reference/settings/).

## Backfill existing Antigravity conversations

```sh
librarian import --harness antigravity
```
