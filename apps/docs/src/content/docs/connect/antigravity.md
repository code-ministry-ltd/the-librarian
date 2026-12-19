---
title: Google Antigravity
description: Connect Google Antigravity to The Librarian 2.0 (Streamable HTTP MCP, Stop capture hook, and fail-closed truncation handling).
---

Google Antigravity connects to The Librarian 2.0 via `mcp_config.json` and the fail-soft capture hook under `integrations/antigravity`, reading `transcript_full.jsonl` (falling back to `transcript.jsonl` with fail-closed privacy protection if any turn content is truncated).

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@stable install --harnesses antigravity
```

This configures `mcpServers.librarian` in `~/.gemini/antigravity-cli/mcp_config.json` (or `~/.gemini/antigravity/mcp_config.json`) with `Authorization: Bearer <token>` and `X-Librarian-Harness: antigravity`.

The installer puts a capture plugin in `~/.gemini/config/plugins/librarian-capture`. Restart Antigravity and check the plugin list. Remove the plugin folder to disable capture. Run `librarian doctor` to check the capture files. Use a fresh test session to confirm delivery.

## Backfill existing Antigravity conversations

```sh
librarian import --harness antigravity
```

## Session controls

Choose `/librarian-private` from the slash menu to toggle [privacy](/guides/private-mode/) for this session. Antigravity may show the full name, `/librarian-capture:librarian-private`. Wait for the confirmation before sharing anything private. To continue a past conversation, ask “Continue a session from The Librarian.”
