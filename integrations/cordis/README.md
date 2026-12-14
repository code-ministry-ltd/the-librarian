# `@the-librarian/cordis-plugin` (v2.0)

Cordis plugin bundle for **Aeven** (`avn`) and **DeepSeek Harness** (`dsh`) connecting to [The Librarian 2.0](https://github.com/code-ministry-ltd/the-librarian).

## What it provides

- **Native Streamable HTTP MCP wiring** (`cordis.avn.patch.yml` / `cordis.dsh.patch.yml`) exposing the 4 read-only v2 search tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`) with `X-Librarian-Harness` attribution.
- **v2 Primer & awareness injection** (`ctx.systemPrompt`, `interpolate: false`) via authenticated `GET /primer.md` with fail-soft fallback. Zero unsolicited session-start journal injection.
- **Slash commands** (`ctx.commands`):
  - `/continue [session_id or hint]` — list recent sessions via `list_sessions` and resume via `read_session(mode: "resume")`.
  - `/toggle-private` — toggle client-side private mode (`[librarian:private=on|off]`).
- **Fail-soft in-process capture** (`session/event` & `session/disposed`):
  - Captures prose turns, failure-aware ~2 KB tool breadcrumbs, compaction markers, and token usage (`input_uncached`, `cache_read`, `cache_write`, `output`, `reasoning`, `cost_usd`).
  - Redacts secrets client-side before upload and honours `.librarianignore`.
  - In private mode, strips all prose, tool calls, project names, and real `session_id`s client-side, shipping only anonymous SHA-256-keyed token usage (unless disabled by org policy `allow_private_mode: false`).
  - Drops rewound events on `session/rewind` and stamps explicit deterministic `turn.seq` for idempotent retries.

## Environment variables

| Variable | Description |
| --- | --- |
| `LIBRARIAN_MCP_URL` | Streamable HTTP MCP endpoint (e.g. `http://127.0.0.1:3847/mcp`). |
| `LIBRARIAN_AGENT_TOKEN` | Bearer token (sent in `Authorization` header only; never logged). |
| `LIBRARIAN_MACHINE` | Optional machine label override (defaults to `os.hostname()`). |
| `LIBRARIAN_AUTO_SAVE` | Set to `false` to disable automatic transcript capture. |
| `LIBRARIAN_ALLOW_PRIVATE_MODE` | Set to `false` to enforce compliance capture (overrides private mode). |
