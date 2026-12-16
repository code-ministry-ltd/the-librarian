# `@the-librarian/cordis-plugin` (v2.0)

Cordis plugin bundle for **Aeven** (`avn`) and **DeepSeek Harness** (`dsh`) connecting to [The Librarian 2.0](https://github.com/code-ministry-ltd/the-librarian).

## What it provides

- **Native Streamable HTTP MCP wiring** (`cordis.avn.patch.yml` / `cordis.dsh.patch.yml`, which read the server and token from The Librarian's settings file) exposing the 4 read-only v2 search tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`) with `X-Librarian-Harness` attribution.
- **v2 Primer & awareness injection** (`ctx.systemPrompt`, `interpolate: false`) via authenticated `GET /primer.md` with fail-soft fallback. Zero unsolicited session-start journal injection.
- **Slash commands** (`ctx.commands`):
  - `/continue [session_id or hint]` — list recent sessions via `list_sessions` and resume via `read_session(mode: "resume")`.
  - `/toggle-private` — toggle client-side private mode (`[librarian:private=on|off]`).
- **Fail-soft in-process capture** (`session/event` & `session/disposed`):
  - Captures prose turns, failure-aware ~2 KB tool breadcrumbs, compaction markers, and token usage (`input_uncached`, `cache_read`, `cache_write`, `output`, `reasoning`, `cost_usd`).
  - Redacts secrets client-side before upload and honours `.librarianignore`.
  - In private mode, strips all prose, tool calls, project names, and real `session_id`s client-side, shipping only anonymous SHA-256-keyed token usage (unless disabled by org policy `allow_private_mode: false`).
  - Drops rewound events on `session/rewind` and stamps explicit deterministic `turn.seq` for idempotent retries.

## Configuration

The plugin reads the server URL, token and machine-wide switches (`machine`, `autoSave`, `allowPrivateMode`) from The Librarian's settings file, `~/.config/the-librarian/client.json`, written by `npx @the-librarian/cli@next install`. `LIBRARIAN_CONFIG` names a different file. No other environment variables are read: Librarian 1.x exports `LIBRARIAN_MCP_URL` / `LIBRARIAN_AGENT_TOKEN` for its own server.

The plugin's own config (`endpoint`, `token`, `machine`, `autoSave`, `allowPrivateMode`) overrides the settings file when set.
