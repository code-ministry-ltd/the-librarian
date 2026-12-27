---
title: The Reading Room Dashboard
description: Browse verbatim transcripts, inspect token spend and cache savings, monitor MCP search quality, and manage your shelf.
---

The Librarian 2.0 serves the **Reading Room** web dashboard directly from `@the-librarian/server-node` (and in The Librarian Cloud). It ships with two WCAG 2.1 AA palettes — **Manuscript** (warm archival light) and **Scriptorium** (deep slate dark) — with all fonts bundled locally and zero external network requests.

The **Help** link on each tab opens the relevant section of this guide.

## Sessions & Search

Search verbatim transcripts across every connected harness with SQLite FTS5 or literal exact matching, filter by project, harness, machine, date range, or failed tool calls, and inspect full turn-by-turn history or session resume payloads in the right-hand inspector.

![Reading Room Sessions view in Manuscript light theme](../../../assets/screenshots/v2/sessions-light.png)

Toggle to **Scriptorium** dark mode from the top bar; the preference is stored locally and follows your OS colour scheme automatically when reset.

![Reading Room Sessions view in Scriptorium dark theme](../../../assets/screenshots/v2/sessions-dark.png)

## Token & Cost Analytics

Track monthly token volume, 12-month trends, daily cache-hit ratios, and estimated USD cost and prompt-cache savings. Click any platform (harness) row to drill down per model, open top sessions directly in the transcript inspector, or customise per-model rates.

Spend is also broken down **by project** (when the month spans more than one) and, on a Librarian Cloud team shelf, **by member** (owners and admins only; members see team totals). Click a project or member to filter the whole page to it. Usage uploaded in private mode carries no project and is listed as *(none or private)*.

![Reading Room Token and Cost Analytics view](../../../assets/screenshots/v2/usage-light.png)

## Tool Usage & Search Quality

Inspect content-free MCP telemetry from `mcp_events`: calls per tool, caller harness and model breakdown, SQL escape-hatch rate, repeat-search rate, error codes, and p50/p95 latencies.

![Reading Room Tool Usage and Search Quality view](../../../assets/screenshots/v2/tools-light.png)

## Settings & Connect

Edit your ≤2 KB Global `AGENTS.md` primer addendum with a live `/primer.md` preview, configure optional bounded session titling, control retention and tool breadcrumbs, download SQLite or NDJSON exports, and generate single-use Tailscale pairing codes for additional machines, each shown with a ready-to-copy `install --remote … --pair-code …` command.

![Reading Room Settings and Connect view](../../../assets/screenshots/v2/settings-light.png)

### Import a Librarian 1.x vault

1. Export the vault as a ZIP in Librarian 1.x. Leave the ZIP compressed.
2. As an owner or admin, open **Settings & Connect → Import 1.x Vault**, choose the ZIP and select **Import Vault**. The limit is 16 MiB compressed and 32 MiB of Markdown. Each file must fit in a single reading window (59,936 characters).
3. Open **Sessions** and choose **Documents** to browse the folders. A search with **All** also finds these memories alongside conversations.

Each folder becomes a collection. Each Markdown file becomes one memory, including its tags and dates. The server redacts recognised secrets and discards the ZIP. Transcript retention settings leave these collections intact.

Uploading again skips unchanged files and updates changed files at the same path. Missing files stay in the collection. A renamed file counts as a new memory. This import is separate from the CLI transcript import.
