---
title: Claude Code
description: Connect Claude Code to The Librarian 2.0 (Streamable HTTP MCP, Stop capture hook, token analytics, and /continue + /toggle-private).
---

Claude Code connects to The Librarian 2.0 via Streamable HTTP MCP (4 read-only search tools) and a fail-soft `Stop` hook that captures verbatim prose, failure-aware tool breadcrumbs, compaction markers, and Anthropic token usage.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli install --harnesses claude
```

This wires `~/.claude.json` with `Authorization: Bearer <token>` and `X-Librarian-Harness: claude`, installs `/continue` and `/toggle-private` under `~/.claude/commands/`, and removes any stale v1 `/handoff` or `/takeover` commands.

To enable automatic `Stop` transcript & token-usage capture, install the Claude Code plugin from `integrations/claude` (or the marketplace) and export `LIBRARIAN_MCP_URL` + `LIBRARIAN_AGENT_TOKEN` via `source ~/.config/the-librarian/env.sh`.

## What gets captured

- Verbatim `user` and `assistant` turns (secrets redacted client-side before upload).
- Failure-aware `tool_use`/`tool_result` breadcrumbs (~2 KB stderr/error tail on failures, compact summary on success).
- Compaction markers for accurate `/continue` (`read_session(mode: "resume")`).
- Token usage (`input_uncached`, `cache_read`, `cache_write`, `output`) deduplicated by `message.id`.

## Privacy & opt-out

- Run `/toggle-private` (or include `[librarian:private=on]`) to strip all prose, tool calls, project names, and real session IDs client-side before upload. Anonymous token counts continue. On an organisation shelf whose admin has disabled private mode, `/toggle-private` is refused and everything is captured; see [Private mode](/guides/private-mode/).
- Add a `.librarianignore` file to any repository (or `~/.config/the-librarian/ignore`) to opt it out completely.
- Set `LIBRARIAN_AUTO_SAVE=false` to pause capture on a machine.

## Backfill existing sessions

```sh
librarian import --harness claude
```
