# The Librarian

![The Librarian](./assets/The%20Librarian.png)

[![CI](https://github.com/code-ministry-ltd/the-librarian/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/code-ministry-ltd/the-librarian/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@the-librarian/cli?color=3f9c8e&label=npm)](https://www.npmjs.com/package/@the-librarian/cli)
[![npm downloads](https://img.shields.io/npm/dw/@the-librarian/cli?color=3f9c8e)](https://www.npmjs.com/package/@the-librarian/cli)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/website-codeministry.net-3f9c8e)](https://codeministry.net/the-librarian/)

> **[Documentation →](https://librarian-docs.codeministry.net/)** — install, connect your agents, guides and reference.
>
> **This branch is The Librarian 2.0 beta.** It's a different product from 1.x, it may change a lot, and it may be dropped. Betas are published to npm's `next` tag: `npx @the-librarian/cli@next install`. Plain `@the-librarian/cli`, the Claude Code marketplace and the docs site are still 1.x, and 1.x servers never update themselves to a beta. The two can run on the same machine: 2.0 keeps its settings in one file of its own (`~/.config/the-librarian/client.json`) and reads none of 1.x's environment variables. See [1.x and the 2.0 beta](apps/docs/src/content/docs/start-here/upgrading-from-v1.md).

**The Librarian keeps every conversation you have with your AI coding agents, word for word, and lets any agent search them.** Capture hooks in each harness upload your turns, failure-aware tool breadcrumbs and token usage to a small SQLite + FTS5 store. Agents get four read-only MCP tools to list, search, read and query those sessions, so they work from exactly what happened instead of a lossy summary. A dashboard shows your sessions, what you're spending on tokens, and how well your agents search.

- **Lossless.** Verbatim turns, never summarised away. Failed tool calls keep their arguments and the tail of the error.
- **Cross-harness.** Start in Claude Code, `/continue` in OpenCode: any agent can resume any session.
- **Read-only for agents.** No write tools and nothing injected unasked. Capture happens in hooks, outside the model.
- **Private by design.** Secrets are redacted on your machine before upload. `/toggle-private` strips a stretch of conversation on your machine, keeping only anonymous token counts.
- **Token analytics.** Monthly and daily spend, per harness and model, cache hit rate and savings, by project, and by member on a team.
- **Self-hosted or Cloud.** A Node.js service on your machine or tailnet, with no Docker or database to run, or [The Librarian Cloud](https://the-librarian.codeministry.net) for you or your team.

## Install

You need Node.js 22.16 or newer (any current LTS: 22, 24 or 26). On the machine that will hold your sessions, one command asks who will connect (your other machines over Tailscale is recommended), starts the server as a background service (`systemd --user` on Linux, `launchd` on macOS) and wires every harness it finds:

```sh
npx @the-librarian/cli@next install
```

It ends by printing the dashboard and MCP server URLs, your admin token (you sign in to the dashboard with it) and a command for connecting another machine. [Install & Connect](apps/docs/src/content/docs/start-here/install.md) walks through it. Then backfill the conversations already on disk:

```sh
npx @the-librarian/cli@next import
```

Other ways to connect:

```sh
# Another machine: the command the server install printed (more codes in the dashboard's Settings & Connect)
npx @the-librarian/cli@next install --remote http://<host>:8787 --pair-code XXXX-XXXX

# The Librarian Cloud (browser device login)
npx @the-librarian/cli@next install --cloud
```

Details: [Install & connect](apps/docs/src/content/docs/start-here/install.md) and the [CLI reference](apps/docs/src/content/docs/reference/cli.md).

## Harnesses

`librarian install` wires all of these. Each integration's README has the manual steps.

| Harness | Integration | Commands |
|---|---|---|
| Claude Code | [`integrations/claude`](./integrations/claude) — MCP config + capture hooks in `~/.claude/settings.json` (also usable as a plugin) | `/continue`, `/toggle-private` |
| Codex | [`integrations/codex`](./integrations/codex) — MCP config + capture hooks | private-mode marker |
| OpenCode | [`integrations/opencode`](./integrations/opencode) — MCP config + capture plugin | `/continue`, `/toggle-private` |
| Pi | [`integrations/pi`](./integrations/pi) — `@the-librarian/pi-extension` | `/continue`, `/toggle-private` |
| Hermes | [`integrations/hermes`](./integrations/hermes) — Python memory provider (stdlib only) | `/continue`, `/toggle-private` |
| Google Antigravity | [`integrations/antigravity`](./integrations/antigravity) — plugin with a `Stop` capture hook | `/continue`, `/toggle-private` skills |
| Aeven, DeepSeek Harness | [`integrations/cordis`](./integrations/cordis) — `@the-librarian/cordis-plugin` | `/continue`, `/toggle-private` |

Every harness gets the same four tools and the same ≤2 KB primer, which teaches agents when to search.

## The four tools

| Tool | What it does |
|---|---|
| `list_sessions` | Recent sessions with titles, summaries and token totals; filter by date, project, harness or machine. |
| `search_sessions` | Full-text (FTS5) or exact search across every turn, with surrounding context and a failed-tools filter. |
| `read_session` | Read turns verbatim, or `mode: "resume"` to load a session's opening and everything since its last compaction. |
| `query_sessions` | Guarded read-only SQL over the session store for questions the other three can't answer. |

Full parameters: [MCP tools reference](apps/docs/src/content/docs/reference/mcp-verbs.md). What agents are told: [the primer](apps/docs/src/content/docs/reference/primer.md).

## Privacy

- Secrets are redacted in the capture hook, before upload, and again on the server.
- A `.librarianignore` file keeps whole repositories out.
- `/toggle-private` (or `[librarian:private=on]`) strips prose, tool calls, the project name and the real session id on your machine; only anonymous token counts are sent. On a Cloud team shelf, an owner or admin can turn private mode off so every session is recorded. See [Private mode](apps/docs/src/content/docs/guides/private-mode.md).
- Bearer tokens travel only in headers. The self-hosted server sends no telemetry.

## Cloud and teams

[The Librarian Cloud](https://the-librarian.codeministry.net) hosts the same core in the EU, with passwordless sign-in, and shared team shelves with roles, invites, per-seat billing and spend by member. See [Cloud & Teams](apps/docs/src/content/docs/guides/cloud-and-teams.md).

## Repository layout

| Path | What it is |
|---|---|
| `packages/core` | Runtime-pure core (no `node:*` imports): schema, ingestion, the four tools, SQL guard, analytics, HTTP and MCP app. Tested on Node and Cloudflare `workerd`. |
| `packages/server-node` | The self-hosted server: `node:sqlite`, config and pairing, retention and titling scheduler, exports, the dashboard. |
| `packages/web` | The Reading Room dashboard (Vite + React), shared with the Cloud. |
| `packages/cli` | `@the-librarian/cli`: `install`, `update`, `server`, `import`, `status`, `doctor`. |
| `integrations/` | One integration per harness, plus `_shared` capture helpers copied into each. |
| `apps/docs` | The documentation site (Starlight), including the archived [v1 docs](apps/docs/src/content/docs/v1/). |
| `docs/` | Architecture map, engineering standards and decision records. |

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local development, and [AGENTS.md](./AGENTS.md) for the rules every change follows. The system map is in [`docs/architecture/`](./docs/architecture/).

## License

Apache-2.0.
