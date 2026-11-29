# The Librarian — Cordis plugin (Aeven & DeepSeek Harness)

[The Librarian](https://github.com/code-ministry-ltd/the-librarian) ships a single Cordis plugin
bundle (`@the-librarian/cordis-plugin`) that works on both **[Aeven](https://github.com/Aeven-AI/Aeven)**
(`avn`) and **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** (`dsh`).

Each harness reads its own bundle manifest key from `package.json`:

- **Aeven** (`avn.bundle.patch` → `./cordis.avn.patch.yml`) mounts `@aeven/mcp-client` alongside
  `@the-librarian/cordis-plugin` (`harness: "aeven"`, `injectPrimer: true`).
- **DeepSeek Harness** (`dsh.bundle.patch` → `./cordis.dsh.patch.yml`) mounts
  `@deepseek-ai/dsh-mcp-client` alongside `@the-librarian/cordis-plugin`
  (`harness: "deepseek-harness"`, `injectPrimer: false` — `dsh-mcp-client` injects MCP
  `initialize.instructions` natively).

The 8 MCP tools (`recall`, `remember`, `flag_memory`, `store_handoff`, `list_handoffs`,
`claim_handoff`, `search_references`, `journal`) are bridged natively under `mcp__librarian__*` by
each harness's built-in MCP client, while the shared Cordis plugin module adds:

- **System prompt (`ctx.systemPrompt`)**: `/healthz` awareness banner, recent journal window
  (`GET /journal.md?max_chars=9500`), and optional primer fallback (`GET /primer.md`).
- **Slash commands (`ctx.commands`)**: `/handoff`, `/takeover`, and `/toggle-private` (matching
  [`docs/slash-commands.md`](../../docs/slash-commands.md)).
- **Automatic capture (`ctx.on('session/event', ...)`)**: in-process prose-only turn capture to
  `POST /transcript` on `turn/end`, respecting forward-only `[librarian:private=on|off]` markers,
  `/toggle-private`, and `session/rewind`.

## Install with the Librarian CLI (recommended)

```sh
npx @the-librarian/cli install      # choose Aeven and/or DeepSeek Harness
npx @the-librarian/cli update       # pull the latest bundle
```

## Install directly

### Aeven

```sh
avn plugin add @the-librarian/cordis-plugin
```

### DeepSeek Harness

```sh
dsh plugin add @the-librarian/cordis-plugin
```

## Configure credentials

Export your server URL and agent bearer token in the shell (or `.env` in `$AVN_HOME` / `$DSH_HOME`):

```sh
export LIBRARIAN_MCP_URL="https://librarian.example.com/mcp"
export LIBRARIAN_AGENT_TOKEN="your-agent-token"
```

If `LIBRARIAN_MCP_URL` is unset, both bundle patches disable the `mcp-librarian` row automatically
(`disabled: !!js "!process.env.LIBRARIAN_MCP_URL"`) and the plugin stays dormant and fail-soft.

## Optional environment switches

- `LIBRARIAN_AUTO_SAVE=false` — disable automatic transcript capture on this machine.
- `LIBRARIAN_JOURNAL=off` — skip automatic session-start journal injection on this machine.

## Plugin configuration (`cordis.patch.yml`)

Every tunable value is exposed in the Schemastery `Config` schema and can be overridden in your
profile's `cordis.patch.yml` under row id `the-librarian`:

| Field | Default | Meaning |
| --- | --- | --- |
| `harness` | `"aeven"` / `"deepseek-harness"` | Harness attribution sent on `POST /transcript` |
| `endpoint` | `""` (reads `LIBRARIAN_MCP_URL`) | Override MCP endpoint URL |
| `token` | `""` (reads `LIBRARIAN_AGENT_TOKEN`) | Override bearer token (marked `secret`) |
| `timeoutMs` | `3000` | Per-request HTTP timeout in milliseconds |
| `injectPrimer` | `true` (Aeven) / `false` (DSH) | Inject `/primer.md` (with bundled fallback) into `ctx.systemPrompt` |
| `injectJournal` | `true` | Inject `GET /journal.md` into `ctx.systemPrompt` |
| `autoSave` | `true` | Capture completed prose turns to `POST /transcript` |
| `maxJournalChars` | `9500` | Character budget requested from `GET /journal.md` |
| `sectionOrder` | `500` | Sort order for the `the-librarian` section in `ctx.systemPrompt` |
