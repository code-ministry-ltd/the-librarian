---
title: OpenCode
description: Connect OpenCode to The Librarian 2.0 (remote MCP, plugin capture with provider/model/cost telemetry, and /continue + /toggle-private).
---

OpenCode connects to The Librarian 2.0 via its remote MCP configuration (`~/.config/opencode/opencode.json`) and the v2 capture plugin under `integrations/opencode`.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses opencode
```

This adds the `mcp.librarian` remote Streamable HTTP entry (with `Authorization` and `X-Librarian-Harness: opencode`) and writes `/continue` and `/toggle-private` commands under `~/.config/opencode/commands/`.

The installer adds `~/.config/opencode/plugins/librarian-capture.ts`. Restart OpenCode to load it. Remove this entry file and restart to disable capture. If you previously copied a manual plugin, remove it before installing. Run `librarian doctor` to check the capture files. Use a fresh test session to confirm delivery.

## What gets captured

- Verbatim prose, paired tool breadcrumbs (in-flight tool calls are held until completion), and compaction summaries.
- Per-message `tokens` (`input`, `cache.read`, `cache.write`, `output`, `reasoning`), `providerID`/`modelID`, and `cost`.
- Client-side secret redaction, `.librarianignore`, and client-side private-mode stripping.

## Backfill existing `opencode.db` sessions

```sh
librarian import --harness opencode
```
