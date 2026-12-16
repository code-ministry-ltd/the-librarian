---
title: Pi
description: Connect Pi coding agent to The Librarian 2.0 (@the-librarian/pi-extension with 4 read-only MCP tools, /continue + /toggle-private, and cost analytics).
---

Pi connects to The Librarian 2.0 via `@the-librarian/pi-extension`, which exposes the 4 read-only v2 search tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`), injects the authenticated `/primer.md` (zero unsolicited journal injection), registers `/continue` and `/toggle-private`, and captures turns, tool breadcrumbs, compaction summaries, and `usage`/`cost.total` telemetry.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses pi
source ~/.config/the-librarian/env.sh
```

The installer registers `npm:@the-librarian/pi-extension@next` (the 2.0 beta) in `~/.pi/agent/settings.json`, replacing any earlier Librarian entry, and writes `LIBRARIAN_MCP_URL`, `LIBRARIAN_AGENT_TOKEN`, and `LIBRARIAN_MACHINE` into `~/.config/the-librarian/env.sh` (`0600`).

## Backfill existing Pi sessions

```sh
librarian import --harness pi
```
