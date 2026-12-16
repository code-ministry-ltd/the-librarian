---
title: Claude Code
description: Connect Claude Code to The Librarian 2.0 (Streamable HTTP MCP, Stop capture hook, token analytics, and /continue + /toggle-private).
---

Claude Code connects to The Librarian 2.0 via Streamable HTTP MCP (4 read-only search tools), a primer delivered at session start, and fail-soft capture hooks that capture verbatim prose, failure-aware tool breadcrumbs, compaction markers, and Anthropic token usage.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses claude
```

This sets up everything Claude Code needs, with no plugin to install:

- **Search:** the `librarian` MCP server in `~/.claude.json`, with `Authorization: Bearer <token>` and `X-Librarian-Harness: claude`.
- **Capture and the primer:** `SessionStart`, `UserPromptSubmit`, `Stop` and `SessionEnd` hooks in `~/.claude/settings.json`. The hook scripts are copied to `~/.config/the-librarian/claude-hooks/`, read the server address and token from `~/.config/the-librarian/client.json`, and keep their progress in `~/.local/state/the-librarian/claude/`. Your own hooks in `settings.json` are kept, and running install again replaces these entries rather than adding more.
- **Commands:** `/continue` and `/toggle-private` under `~/.claude/commands/`, removing any stale v1 `/handoff` or `/takeover` commands.

The hooks read the server and token from the [settings file](/reference/settings/) and ignore the `LIBRARIAN_MCP_URL` and `LIBRARIAN_AGENT_TOKEN` shell variables that Librarian 1.x sets for its own server. On a machine that still runs the 1.x Claude Code plugin, both keep working: 1.x captures to the 1.x server and 2.x to the 2.x server.

The hooks run `node`, so Node must be on the `PATH` Claude Code starts its hooks with. If `~/.claude/settings.json` can't be read as JSON, install leaves it alone and sets up search and commands only, saying capture was not wired.

Use either these hooks or the Claude Code plugin from the marketplace, not both: with both, the primer is delivered twice and every turn is sent twice (the server keeps one copy). During the 2.0 beta the marketplace still serves the 1.x plugin, which is fine to keep alongside, since it talks to your 1.x server.

To remove the 2.x hooks, delete the entries whose command contains `the-librarian/claude-hooks` from `~/.claude/settings.json`.

## What gets captured

- Verbatim `user` and `assistant` turns (secrets redacted client-side before upload).
- Failure-aware `tool_use`/`tool_result` breadcrumbs (~2 KB stderr/error tail on failures, compact summary on success).
- Compaction markers for accurate `/continue` (`read_session(mode: "resume")`).
- Token usage (`input_uncached`, `cache_read`, `cache_write`, `output`) deduplicated by `message.id`.

## Privacy & opt-out

- Run `/toggle-private` (or include `[librarian:private=on]`) to strip all prose, tool calls, project names, and real session IDs client-side before upload. Anonymous token counts continue. On an organisation shelf whose admin has disabled private mode, `/toggle-private` is refused and everything is captured; see [Private mode](/guides/private-mode/).
- Add a `.librarianignore` file to any repository (or `~/.config/the-librarian/ignore`) to opt it out completely.
- Add `"autoSave": false` to the [settings file](/reference/settings/) to pause capture on a machine.

## Backfill existing sessions

```sh
librarian import --harness claude
```
