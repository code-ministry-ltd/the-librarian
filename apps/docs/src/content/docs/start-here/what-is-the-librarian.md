---
title: What is The Librarian 2.0?
description: Lossless transcript memory, four read-only MCP tools, and token analytics across every AI coding harness.
---

The Librarian 2.0 is a portable, agent-agnostic memory and analytics layer built around a simple premise: **keep the raw transcripts, index them with SQLite + FTS5, and let frontier agents search them directly.**

Instead of running lossy background LLM extraction pipelines over your conversations, v2 stores verbatim turns, failure-aware tool call breadcrumbs, and per-step token/cache metrics across all eight supported coding harnesses.

## Core capabilities

- **Four read-only MCP tools:** `list_sessions`, `search_sessions`, `read_session` (including `mode: "resume"` for cross-harness continuation), and `query_sessions` (guarded read-only SQLite SQL).
- **Zero agent write tools:** Capture happens automatically in your harness hooks with client-side secret redaction and `.librarianignore` filtering.
- **Privacy first:** Turning on private mode (`/toggle-private`) strips all prose, tool calls, project names, and real session IDs on your machine before anything leaves the host while keeping anonymous token/cost charts accurate.
- **Token & MCP tool analytics:** Monthly trends, per-harness and per-model breakdowns, cache hit rates and savings, plus search-quality telemetry.
- **Self-hosted or Cloud:** Run the lightweight Node.js server (22.16 or newer) locally (or over Tailscale) with no Docker, or connect to hosted Cloudflare Cloud.

Looking for the 1.x curated memory / handoff / journal docs? Browse the [archived v1 documentation](/v1/).
