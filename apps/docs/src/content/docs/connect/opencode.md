---
title: OpenCode
description: Connect OpenCode to The Librarian 2.0 (remote MCP, plugin capture with provider/model/cost telemetry, and session privacy).
---

OpenCode connects to The Librarian 2.0 via its remote MCP configuration (`~/.config/opencode/opencode.json`) and the v2 capture plugin under `integrations/opencode`.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@stable install --harnesses opencode
```

This adds the `mcp.librarian` remote Streamable HTTP entry (with `Authorization` and `X-Librarian-Harness: opencode`).

The installer adds `~/.config/opencode/plugins/librarian-capture/` for OpenCode 2.x, or `librarian-capture.ts` in the same plugins folder for 1.x. Restart OpenCode to load it. Remove the installed entry and restart to disable capture. If you previously copied a manual plugin, remove it before installing. Run `librarian doctor` to check the capture files. Use a fresh test session to confirm delivery.

## What gets captured

- Verbatim prose, paired tool breadcrumbs (in-flight tool calls are held until completion), and compaction summaries.
- Per-message `tokens` (`input`, `cache.read`, `cache.write`, `output`, `reasoning`), `providerID`/`modelID`, and `cost`.
- Client-side secret redaction, `.librarianignore`, and client-side private-mode stripping.

## Backfill existing `opencode.db` sessions

```sh
librarian import --harness opencode
```

## Session controls

In the OpenCode 2.x terminal, use `/librarian-private` to toggle [privacy](/guides/private-mode/) for this session. On OpenCode 1.x, use `!librarian private`. To continue a past conversation, ask “Continue a session from The Librarian.”
