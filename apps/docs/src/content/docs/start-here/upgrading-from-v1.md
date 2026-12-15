---
title: Upgrading from 1.x (or staying on v1)
description: What changes in The Librarian 2.0, how to move a 1.x install to v2, and how to pin every part of a 1.x install so it keeps working unchanged.
---

The Librarian 2.0 is a different product from 1.x, not an update to it:

| | 1.x | 2.0 |
|---|---|---|
| What it keeps | Curated **memories**, handoffs and references in a markdown + git vault | Verbatim **transcripts**: every turn, failure-aware tool breadcrumbs and token usage, in SQLite + FTS5 |
| Agent tools | 8 verbs, including write tools (`remember`, `store_handoff`, …) | 4 read-only tools: `list_sessions`, `search_sessions`, `read_session`, `query_sessions` |
| Who writes | A curator LLM files and grooms memories | Nobody: capture hooks upload transcripts, and agents search them directly |
| Slash commands | `/handoff`, `/takeover`, `/toggle-private` | `/continue`, `/toggle-private` |
| Server | Docker container (MCP on one port, dashboard on `:3042`) | Node 24 service, no Docker needed (MCP and dashboard on `:8787`) |

There is no automatic migration, and none is needed to keep 1.x running. **From 1.54.9, a 1.x server never updates itself to 2.x:** `librarian server update` and the automatic update timer skip any 2.x release and print a notice pointing to these docs.

:::caution[Older than 1.54.9?]
Earlier 1.x servers have no such cap: their `server update` and automatic update would try to install 2.x. Check with `npx @the-librarian/cli@1 server status`, and if you're below 1.54.9, run `npx @the-librarian/cli@1 server update` now to move to 1.54.9, or turn automatic updates off.
:::

## Staying on v1

1.x is frozen at `1.54.9` and stays available. What needs care is anything that fetches "the latest" version, because the latest is now 2.x. Pin each part you use:

| Part | Pin it to v1 |
|---|---|
| The `librarian` CLI | Run `npx @the-librarian/cli@1 …` (for example `npx @the-librarian/cli@1 server update`), or `npm i -g @the-librarian/cli@1`. Plain `npx @the-librarian/cli` now runs v2. |
| Docker image (if you run it yourself) | Use `ghcr.io/code-ministry-ltd/the-librarian:v1` or `:v1.54.9`. **`:latest` is now v2.** Servers managed by `librarian server up` already run a pinned image. |
| Claude Code plugin | The marketplace follows the repository's default branch, which is now v2. Re-add it pinned to the `v1` branch: `/plugin marketplace remove the-librarian`, then `/plugin marketplace add code-ministry-ltd/the-librarian#v1`, then reinstall the plugin. Removing a marketplace uninstalls its plugins, so the reinstall is required. |
| Pi extension | `pi install npm:@the-librarian/pi-extension@1` |
| Aeven / DeepSeek Harness | Mount `@the-librarian/cordis-plugin@1`. |
| Codex, OpenCode, Antigravity, Hermes | These files were copied by the CLI and don't update on their own. Refresh them only with `npx @the-librarian/cli@1 update`. |

The 1.x documentation is archived in full at [/v1/](/v1/).

## Moving to v2

v2 starts with an empty shelf, then fills it from the transcripts your harnesses already keep on disk. Your 1.x server and data are untouched, so you can run both while you try v2 and go back at any time.

1. **Install v2** on the machine that will host it (or [connect to the Cloud](/guides/cloud-and-teams/)):

   ```sh
   npx @the-librarian/cli install
   ```

   This starts the v2 server as a background service on port `8787` and rewires every harness it finds to v2: MCP config, `/continue` and `/toggle-private`. For Claude Code it also adds v2's capture and primer hooks to `~/.claude/settings.json`; the 1.x plugin is left alone, so while both are installed each version captures to its own server.

   v2 keeps its data in its own folder. If `LIBRARIAN_DATA_DIR` (or `--data-dir`) points at a 1.x data folder, v2 stops with "This folder holds Librarian 1.x data, so 2.x won't use it" and writes nothing there. Unset it, or point it somewhere else.

2. **Backfill your history.** v2 reads past conversations straight from each harness's own files:

   ```sh
   npx @the-librarian/cli import
   ```

   It redacts secrets, honours `.librarianignore` and skips private-mode stretches. Run it on every machine you used.

3. **Keep what your memories taught your agents (optional).** v2 has no memory store; standing instructions belong in the [primer](/reference/primer/) addendum (Settings → Primer); the default primer and your addendum together are capped at 2 KB. Export your active 1.x memories to a markdown file to choose from:

   ```sh
   # Copy the 1.x data volume out of Docker (read-only mount), then export.
   docker run --rm -v librarian_data:/data:ro -v "$PWD/librarian-v1":/out alpine cp -a /data/. /out/
   npx @the-librarian/cli import-v1 ./librarian-v1 --out v1-memories.md
   ```

   `import-v1` redacts secrets and writes nothing to your v2 shelf. Pass `--include-archived` to include archived memories.

4. **Retire 1.x when you're ready.** Stop it with `npx @the-librarian/cli@1 server down`. Its data volume stays until you remove it yourself.

### What has no v2 equivalent

- **Handoffs.** Use `/continue` instead: it lists recent sessions from any harness and loads the chosen one with `read_session(mode: "resume")`, so the next agent picks up from the actual conversation.
- **`remember` / `recall`.** Agents search what actually happened with `search_sessions`, and read it with `read_session`.
- **References and the journal.** `search_sessions` and `list_sessions` cover past conversations; v2 doesn't index long-form documents.
- **The curator.** There is nothing to curate: v2 stores transcripts verbatim.
