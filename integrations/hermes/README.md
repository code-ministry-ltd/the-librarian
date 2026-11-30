# The Librarian — Hermes Memory Provider

A [Hermes Agent](https://github.com/NousResearch/hermes-agent) **Memory
Provider** backed by The Librarian: durable cross-session memory and
cross-harness handoffs, proxied to a Librarian HTTP MCP server you point at
(local or remote). Python ≥ 3.11, **stdlib-only at runtime** (no pip
dependencies).

## What you get

- **The 8-verb agent surface** as Hermes tools — `recall`, `remember`,
  `flag_memory`, `store_handoff`, `list_handoffs`, `claim_handoff`,
  `search_references`, `journal`. Each call is proxied over HTTP MCP (`tools/call`),
  auto-scoped to your configured `agent_id` (and `project_key` for handoffs),
  with memory ids surfaced so the flag-after-recall loop works.
- **Curator review of flagged memories** — `flag_memory` asks the curator to
  review a wrong or outdated memory: it may correct it in place, propose a
  correction, or leave the flag for a person. Its response reports queue
  status, not completion.
- **The primer in the system prompt** — `system_prompt_block()` returns the
  primer (shipped default plus optional addendum) fetched from the server's `GET /primer.md`
  (cached per session). The primer teaches the recall/remember loop and the
  handoff / private-mode protocols, so no per-harness prompt code is
  needed.
- **The journal at session start** — the same block carries the recent window of
  the [journal](https://librarian-docs.codeministry.net/guides/journal/)
  (`GET /journal.md?max_chars=9500`, token in the header) after the primer,
  fetched once per Hermes session. Set `"journal": false` in `config.json` (or
  `LIBRARIAN_JOURNAL=off`) to leave it out;
  the `journal` tool stays available. Captured exchanges are labelled with the git
  repository Hermes runs in (none outside a repository — a gateway's service
  folder isn't a project), once `/healthz` shows the server accepts the label.
- **Automatic per-turn capture** — after every completed turn Hermes hands the
  provider both halves of the exchange (`sync_turn`), and the adapter ships that
  as a delta to the server's `POST /transcript` door for the curator to mine for
  durable memories. Default-on; opt out with `"auto_save": false` in
  `config.json` (or `LIBRARIAN_AUTO_SAVE=false`).
  Forward-only private mode is honoured (a `[librarian:private=on]` exchange and
  every exchange until `[librarian:private=off]` is never shipped), the
  conversation is keyed by Hermes' own session id (concurrent sessions never
  collide), and it is fully fail-soft — a Librarian outage never blocks a turn.
  Private mode is an in-conversation instruction; the server cannot verify its
  marker. A curator review queued by a flag from public context may still correct that memory after switching private; the toggle does not cancel queued work.
- **Optional slash commands** — `/librarian-handoff`, `/takeover`,
  `/toggle-private`: thin prompt templates over the same protocols, registered
  only when the plugin is also enabled as a general plugin. Nothing is lost
  without them; the primer is the canonical definition.
- **Fail-soft everywhere** — if the Librarian is unreachable, the primer
  degrades to empty, tool calls return a JSON error envelope
  (`{"ok": false, "error": {...}}`), and a turn is never blocked.

## Install

### The easy way — the Librarian CLI (recommended)

```sh
npx @the-librarian/cli install      # choose Hermes; paste your MCP URL + token
npx @the-librarian/cli update       # later: refresh the provider
```

`install` copies the provider into `~/.hermes/plugins/librarian` and sets
`memory.provider = librarian` in your Hermes config for you. Run it with `npx`,
or `npm i -g @the-librarian/cli` once and call `librarian install` /
`librarian update` directly. Prefer to wire it by hand? See below.

### Manual setup

The plugin is the `librarian/` directory in this folder — Hermes loads memory
providers by directory scan, not pip. Per the `MemoryProvider` ABC: *"Plugins
ship in `plugins/memory/<name>/` and are activated via the `memory.provider`
config key."*

```sh
# 1. Put the package where Hermes scans for plugins:
cp -r integrations/hermes/librarian ~/.hermes/plugins/librarian
#    (or plugins/memory/librarian/ inside a hermes-agent checkout)

# 2. Provide the bearer token (never stored in config files):
export LIBRARIAN_AGENT_TOKEN="<your-agent-token>"

# 3. Activate + configure:
hermes memory setup          # pick "librarian", enter the endpoint
#    — or set the config key directly: memory.provider = librarian

# 4. (Optional) the slash commands:
hermes plugins enable librarian
```

## Configure

`hermes memory setup` collects (non-secret values land in
`$HERMES_HOME/librarian/config.json`, mode 0600):

| Field | Required | Notes |
| --- | --- | --- |
| `endpoint` | yes | Librarian HTTP MCP URL, e.g. `https://librarian.example.com/mcp` |
| `token` | yes | Bearer token — read from the `LIBRARIAN_AGENT_TOKEN` env var; never written to disk by this plugin |
| `agent_id` | no | Canonical agent id (omit if the token is agent-bound server-side) |
| `project_key` | no | Default project scope injected into handoff calls (memories are project-less) |
| `auto_save` | no | Automatically ship completed turns to `POST /transcript` (default `true`; env override `LIBRARIAN_AUTO_SAVE=false`) |
| `journal` | no | Include the recent journal window in the system prompt (default `true`; env override `LIBRARIAN_JOURNAL=off`) |
| `timeout_ms` | no | Per-call timeout (default 15000) |

The primer is fetched from `GET <server>/primer.md` (derived from the
endpoint's origin). That endpoint is deliberately unauthenticated server-side,
so the primer fetch sends no credentials.

### Remote Librarian

The Librarian's no-auth mode is **localhost-only**, so a remote endpoint
**must** carry a token over **HTTPS**. The client never follows redirects and
sends the token only in the `Authorization` header of tool calls.

## Development

```sh
cd integrations/hermes
pip install -r requirements-dev.txt
pytest
```

The suite is network-free (injected transports stand in for the HTTP server)
and includes a parity test that checks the advertised tool schemas against the
server's source of truth in `packages/mcp-server/src/mcp/tools/`. CI runs it
via `.github/workflows/hermes-tests.yml`.

### Updating the Hermes Plugin Catalog

The plugin code lives only in `integrations/hermes/librarian/` here;
`NousResearch/hermes-agent/plugin-catalog/librarian.yaml` is a pointer file
pinned to an exact commit SHA on `main`. You do **not** need to update it on
unrelated monorepo releases — only when `integrations/hermes/librarian/`
itself changes and you want `hermes plugins install librarian` /
`hermes plugins update librarian` users to receive the update:

1. Align `version` in `integrations/hermes/librarian/plugin.yaml` and
   `integrations/hermes/librarian/__init__.py` with the release version and
   merge your PR to `main`.
2. Open a PR against `NousResearch/hermes-agent` updating `sha` (the full
   40-character commit SHA on `main`) and `version` in
   `plugin-catalog/librarian.yaml` (and `requires_hermes` / `capabilities` if
   changed). Validate with `scripts/validate_plugin_catalog.py` and
   `hermes plugins validate` before opening the PR.
