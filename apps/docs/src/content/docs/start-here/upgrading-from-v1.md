---
title: 1.x and the 2.0 beta
description: What The Librarian 2.0 beta is, why 1.x installs are unaffected, and how to try 2.0 without disturbing 1.x.
---

The Librarian 2.0 is a different product from 1.x, not an update to it. It is in **beta**: it may change a lot, and if it doesn't prove better than 1.x it may be dropped.

| | 1.x | 2.0 |
|---|---|---|
| What it keeps | Curated **memories**, handoffs and references in a markdown + git vault | Verbatim **transcripts**: every turn, failure-aware tool breadcrumbs and token usage, in SQLite + FTS5 |
| Agent tools | 8 verbs, including write tools (`remember`, `store_handoff`, …) | 4 read-only tools: `list_sessions`, `search_sessions`, `read_session`, `query_sessions` |
| Who writes | A curator LLM files and grooms memories | Nobody: capture hooks upload transcripts, and agents search them directly |
| Slash commands | `/handoff`, `/takeover`, `/toggle-private` | [Session privacy](/guides/private-mode/) and conversational resume |
| Server | Docker container (MCP on one port, dashboard on `:3042`) | Node.js service (22.16+), no Docker (MCP and dashboard on `:8787`) |

## Nothing changes for 1.x

The beta is published so that nothing a 1.x install uses moves:

| 1.x uses | During the beta |
|---|---|
| Server self-update (`librarian server update` and the update timer) | Betas are GitHub pre-releases, which 1.x never updates to, whatever its version. |
| `npx @the-librarian/cli`, `@the-librarian/pi-extension`, `@the-librarian/cordis-plugin` | npm's `latest` tag stays 1.x. Betas are only on `next`. |
| The Docker image `ghcr.io/code-ministry-ltd/the-librarian` | 2.0 has no Docker image, so every tag stays 1.x. |
| The Claude Code plugin marketplace | Follows the `main` branch, which stays 1.x. |
| Codex, OpenCode, Antigravity and Pi settings | Only change if you run the 2.0 installer on that machine (see below). |
| Hermes settings and plugin | The 2.0 installer writes nothing into Hermes, and the Hermes plugin store lists the 1.x plugin. |

## Trying the beta

You can try it on the machine that runs 1.x. A spare computer or VM is still the most cautious choice.

```sh
npx @the-librarian/cli@next install
npx @the-librarian/cli@next import   # backfill past conversations from your harnesses' own files
```

v2 starts with an empty shelf and fills it from the transcripts your harnesses already keep on disk. `import` redacts secrets, honours `.librarianignore` and skips private-mode stretches.

### On a machine that also runs 1.x

Your 1.x server and data are never touched. v2 keeps everything in its own folders, none of them inside 1.x's `~/.librarian` ([what is where](/reference/settings/)). If you point `--data-dir` at a 1.x data folder, v2 stops with "This folder holds Librarian 1.x data, so 2.x won't use it" and writes nothing there.

v2 reads its settings only from its own [settings file](/reference/settings/), never from the `LIBRARIAN_*` variables 1.x sets in your shell. So a harness wired to v2 talks only to v2, and one still on 1.x talks only to 1.x.

Each harness uses one version at a time. `install` switches every harness it finds to v2; limit it with `--harnesses` to keep the others on 1.x.

- **Claude Code** can run both. The installer adds v2's own capture and primer hooks to `~/.claude/settings.json` and leaves the 1.x plugin alone, so each version captures to its own server. Install with `--harnesses claude`.
- **Pi, Codex, OpenCode and Antigravity** switch to v2: 1.x and v2 use the same slot in their settings (the `librarian` MCP server, Pi's Librarian package), so v2 replaces 1.x's entry.
- **Hermes** stays on 1.x. It has one Librarian memory provider at a time, and the plugin store installs the 1.x one. The v2 provider uses the URL and token saved with `hermes memory setup` first, the same place 1.x keeps them, so if you switch Hermes to v2 yourself, enter v2's URL and token there.

To put harnesses back on 1.x, run `npx @the-librarian/cli@1 update`. For Pi, also remove the `npm:@the-librarian/pi-extension@next` entry from `~/.pi/agent/settings.json`.

## Your 1.x memories

v2 has no memory store; standing instructions belong in the [primer](/reference/primer/) addendum (Settings → Primer). A way to bring a 1.x vault into v2 as searchable documents is planned for a later beta.

### What has no v2 equivalent

- **Handoffs.** Ask the agent to continue a Librarian session. It lists recent sessions from any harness and loads the chosen one with `read_session(mode: "resume")`, so the next agent picks up from the actual conversation.
- **`remember` / `recall`.** Agents search what actually happened with `search_sessions`, and read it with `read_session`.
- **References and the journal.** `search_sessions` and `list_sessions` cover past conversations.
- **The curator.** There is nothing to curate: v2 stores transcripts verbatim.

## Staying on 1.x

1.x stays available, at `1.54.9`. Nothing needs pinning while 2.0 is in beta. If 2.0 is ever released as stable, anything that fetches "the latest" version would move to it, so pin now if you want to be sure:

| Part | Pin it to 1.x |
|---|---|
| The `librarian` CLI | `npx @the-librarian/cli@1 …`, or `npm i -g @the-librarian/cli@1` |
| Docker image | `ghcr.io/code-ministry-ltd/the-librarian:v1` or `:v1.54.9` |
| Claude Code plugin | `/plugin marketplace remove the-librarian`, then `/plugin marketplace add code-ministry-ltd/the-librarian#v1`, then reinstall the plugin. Removing a marketplace uninstalls its plugins, so the reinstall is required. |
| Pi extension | `pi install npm:@the-librarian/pi-extension@1` |
| Aeven / DeepSeek Harness | Mount `@the-librarian/cordis-plugin@1`. |

1.x servers older than 1.54.9 would also update themselves to a stable 2.0. Check with `npx @the-librarian/cli@1 server status`, and update with `npx @the-librarian/cli@1 server update`.

The 1.x documentation is archived in full at [/v1/](/v1/).
