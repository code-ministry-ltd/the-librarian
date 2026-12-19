---
title: Pi
description: Connect Pi coding agent to The Librarian 2.0 (@the-librarian/pi-extension with 4 read-only MCP tools, session privacy, and cost analytics).
---

Pi connects to The Librarian 2.0 via `@the-librarian/pi-extension`, which exposes the 4 read-only v2 search tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`), injects the authenticated `/primer.md` (zero unsolicited journal injection), registers `!librarian private`, and captures turns, tool breadcrumbs, compaction summaries, and `usage`/`cost.total` telemetry.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@stable install --harnesses pi
```

The installer registers the matching version of `npm:@the-librarian/pi-extension` in `~/.pi/agent/settings.json`, replacing any earlier Librarian entry. The extension reads the server and token from the [settings file](/reference/settings/), so there is nothing to add to your shell profile.

## Backfill existing Pi sessions

```sh
librarian import --harness pi
```

## Session controls

Use `!librarian private` to toggle [privacy](/guides/private-mode/) for this session. To resume past work, ask “Continue a session from The Librarian.”
