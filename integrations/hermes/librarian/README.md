# The Librarian 2.0 — Hermes Memory Provider

Lossless transcript memory and token-analytics plugin for [Hermes Agent](https://github.com/NousResearch/hermes-agent) backed by [The Librarian 2.0](https://github.com/code-ministry-ltd/the-librarian).

## What it provides

- **4 read-only MCP search tools**: `list_sessions`, `search_sessions`, `read_session`, `query_sessions` (zero agent write tools).
- **Primer delivery (`system_prompt_block`)**: fetches `GET /primer.md` with Bearer auth once per session (zero unsolicited journal injection).
- **Session privacy**: `/librarian-private` toggles capture for this session. Ask the agent to continue a previous Librarian session.
- **Client-redacted auto-capture (`sync_turn` / `on_session_end`)**: ships verbatim prose, failure-aware ~2 KB tool breadcrumbs, and token usage to `POST /transcript`, redacting secrets client-side, honouring `.librarianignore`, and stripping conversation content, tool calls, the project name, and the real session ID in private mode.

## Configuration

In each Hermes profile, run `hermes memory setup` (or use the Hermes dashboard), choose "librarian", and enter the Librarian `/mcp` URL and agent token for the shelf you want to use. Hermes stores the token in that profile's secret store. A token inherited from the shell cannot configure a profile. Set the optional machine label in Hermes or use the default hostname.

Turning off *Auto-Capture Turns* in Hermes, setting `LIBRARIAN_AUTO_SAVE=false` in that profile's `.env`, or setting `autoSave: false` in the machine-wide `client.json` stops automatic capture. A team shelf owner or admin can disable private mode. The profile can also disable it with `LIBRARIAN_ALLOW_PRIVATE_MODE=false` in its `.env`. Team policy cannot force local auto-capture on.

Privacy timestamps are stored per profile under `$HERMES_HOME/librarian/privacy/`. Both capture and import honor earlier timestamps from the shared state location. If private mode is disabled while a conversation is already private, capture pauses until you turn private mode off for that conversation.

Private capture sends token data, timestamps, model, harness, an anonymized event ID, and the machine label. The profile's agent token authenticates that upload.
