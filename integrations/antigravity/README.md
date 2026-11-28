# The Librarian — Google Antigravity integration

[The Librarian](https://github.com/code-ministry-ltd/the-librarian) gives Google Antigravity
(CLI `agy`, Antigravity App, and Antigravity IDE) durable, shared memory and cross-harness
handoffs over native Streamable HTTP MCP: 8 tools (`recall`, `remember`, `flag_memory`,
`store_handoff`, `list_handoffs`, `claim_handoff`, `search_references`, `journal`) plus the
server primer.

**The MCP config alone is fully functional.** Antigravity connects to the Streamable HTTP
server natively and exposes all 8 tools and instructions. The plugin bundles the MCP config
with three slash-command skills (`/handoff`, `/takeover`, `/toggle-private`) and fail-soft
lifecycle hooks for **session-start awareness**, **recent journal injection**, and
**automatic transcript capture**.

## Install with the Librarian CLI (recommended)

```sh
npx @the-librarian/cli install      # choose Antigravity; paste your MCP URL + token
npx @the-librarian/cli update       # later: pull the latest plugin
```

## Install directly with `agy`

Install straight from this repository (no Marketplace wait required):

```sh
agy plugin install https://github.com/code-ministry-ltd/the-librarian/tree/main/integrations/antigravity
```

Or install from the **Antigravity Plugin Marketplace** once listed (`Customizations → Plugins → Marketplace → The Librarian`).

When installed via `agy plugin install` or `librarian install`, Antigravity leaves the
plugin **disabled** (`enabled: false`) until you fill in its two MCP variables. Open
`/plugin` in Antigravity, enter:

- `LIBRARIAN_MCP_URL` — your Librarian MCP URL (e.g. `https://librarian.example.com/mcp`)
- `LIBRARIAN_AGENT_TOKEN` — your agent bearer token (marked `sensitive: true`)

and then enable `the-librarian`. (Do not enable it before filling in those variables, or
Antigravity will pass literal `${LIBRARIAN_MCP_URL}` placeholders.)

> **Important: MCP variables vs. hook environment variables.** Antigravity injects the plugin's
> `mcp_config.json` `variables` into the MCP connection (so all 8 tools, the primer, and the
> slash commands work immediately), and passes `PLUGIN_ROOT` and `PLUGIN_DATA` to plugin hooks
> — it does **not** pass `mcp_config.json` `variables` into hook scripts. To enable **automatic
> capture** and **session-start journal injection**, also export `LIBRARIAN_MCP_URL` and
> `LIBRARIAN_AGENT_TOKEN` in the shell environment that launches Antigravity (e.g. `~/.zshrc`
> or `~/.bashrc`). If they are not exported, hooks fail soft and your turns are never blocked.

## Plain MCP config (no plugin)

If you only want the 8 MCP tools without skills or capture hooks:

```sh
agy mcp add --type http --header "Authorization: Bearer $LIBRARIAN_AGENT_TOKEN" \
  librarian "$LIBRARIAN_MCP_URL"
```

## Slash-command skills

Antigravity exposes the plugin's bundled skills under `skills/` as slash commands:

| Command | What it does |
| --- | --- |
| `/handoff` | Author a five-section narrative and persist it via `store_handoff` for cross-harness pickup |
| `/takeover` | List candidate handoffs (`list_handoffs`), atomically claim one (`claim_handoff`), inject the document |
| `/toggle-private` | Flip the `[librarian:private=on\|off]` marker — pure in-conversation, no server state |

All three are thin templates over the primer protocols — saying "hand this off" or "go private" in plain language works identically.

## Automatic capture & awareness hooks

The plugin ships fail-soft hooks (Node 22 stdlib only, zero runtime dependencies) in
[`hooks.json`](./hooks.json) + [`scripts/`](./scripts):

| Hook | Script | What it does |
| --- | --- | --- |
| `SessionStart` | `on-session-start.mjs` | Probes `/healthz` and injects a deterministic awareness + capture-status banner via `injectSteps`. Degrades to awareness-only if unreachable. |
| `SessionStart` | `on-session-start-journal.mjs` | Injects the recent journal window (`GET /journal.md?max_chars=9500`) via `injectSteps` when the server has the journal enabled. Prints `{}` on any failure. |
| `Stop` | `on-stop.mjs` | Tails Antigravity's `transcript.jsonl` from a byte-offset cursor (`${PLUGIN_DATA:-$HOME/.librarian/antigravity-plugin-data}/cursors/<conversationId>`) and posts prose-only deltas (`harness: "antigravity"`) to `POST /transcript`. |

**Capture is default-on**, gated two ways:

- **Per-turn private skip.** Any turn under `[librarian:private=on]` (and toggle-marker turns themselves) is never shipped, and the cursor advances forward-only so toggling back off never retroactively ships private turns.
- **`LIBRARIAN_AUTO_SAVE=false`** — per-machine kill-switch; nothing ships or buffers on this machine.
- **Server-authoritative** — the server buffers only while curator intake or the journal is enabled in the dashboard.

Every hook is fail-soft: a network, parse, or server error logs one line to
`${PLUGIN_DATA:-$HOME/.librarian/antigravity-plugin-data}/capture.log` (never turn text or tokens),
prints valid JSON (`{}`), and exits `0`.

## Configuration

| Variable | Required | Purpose |
| --- | --- | --- |
| `LIBRARIAN_MCP_URL` | yes | Librarian HTTP MCP URL, e.g. `https://librarian.example.com/mcp` |
| `LIBRARIAN_AGENT_TOKEN` | yes | Bearer token (sent in the `Authorization` header only) |
| `LIBRARIAN_AUTO_SAVE` | no | Set to `false` to disable automatic capture on this machine (default-on) |
| `LIBRARIAN_JOURNAL` | no | Set to `off` (`false` / `0` / `no`) to skip session-start journal injection |

## Troubleshooting

**Validate the plugin locally:**

```sh
agy plugin validate --strict integrations/antigravity
```

**MCP tools work, but automatic capture isn't shipping:** verify `LIBRARIAN_MCP_URL` and
`LIBRARIAN_AGENT_TOKEN` are exported in your shell (not only in the plugin's MCP variables),
and check `${PLUGIN_DATA:-$HOME/.librarian/antigravity-plugin-data}/capture.log`.

## License

Apache-2.0 (same as the monorepo).
