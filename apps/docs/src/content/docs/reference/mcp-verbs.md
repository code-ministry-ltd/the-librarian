---
title: MCP Tools Reference
description: The four read-only MCP tools exposed by The Librarian 2.0.
---

> Generated schemas and parameter descriptions will be wired from `@the-librarian/core` in Phase 1.8 (`pnpm build && pnpm docs:gen`). For v1's retired 8-verb surface, see [v1 MCP verbs](/v1/reference/mcp-verbs/).

The Librarian 2.0 exposes **four read-only MCP tools**:

- `list_sessions` — browse and filter captured sessions by project, harness, machine, or date range (with token totals and optional title/summary).
- `search_sessions` — search verbatim transcripts and tool breadcrumbs with FTS5, exact substring matching (`exact`), tool-failure filtering (`tool_ok`), and surrounding `context_turns`.
- `read_session` — read batched turn windows or resume a prior session cleanly via `mode: "resume"`.
- `query_sessions` — run guarded read-only SQLite `SELECT` queries against your session and usage tables.
