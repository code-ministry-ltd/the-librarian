# The Librarian 2.0 — Hermes Memory Provider

Lossless transcript memory and token-analytics plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent) backed by [The Librarian 2.0](https://github.com/code-ministry-ltd/the-librarian).

## What it provides

- **4 read-only MCP search tools**: `list_sessions`, `search_sessions`, `read_session`, `query_sessions` (zero agent write tools).
- **Primer delivery (`system_prompt_block`)**: fetches `GET /primer.md` with Bearer auth once per session (zero unsolicited journal injection).
- **Slash commands**: `/continue [session_id or hint]` and `/toggle-private`.
- **Client-redacted auto-capture (`sync_turn` / `on_session_end`)**: ships verbatim prose, failure-aware ~2 KB tool breadcrumbs, and token usage to `POST /transcript`, redacting secrets client-side, honouring `.librarianignore`, and stripping all prose/tools/project/real `session_id` in private mode (shipping only anonymous SHA-256 `priv:<32hex>` token usage unless org admin disables private mode).

## Configuration

Run `npx @the-librarian/cli@next install --harnesses hermes`. The provider reads the server URL, token, `machine`, `autoSave` and `allowPrivateMode` from The Librarian's settings file (`~/.config/the-librarian/client.json`; `LIBRARIAN_CONFIG` names another).

Without that file, run `hermes memory setup` (or configure the provider in the Hermes dashboard) with your Librarian `/mcp` URL and agent token.
