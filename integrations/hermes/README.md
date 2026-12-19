# Hermes Integration (`integrations/hermes`) — The Librarian 2.0

Python stdlib-only Hermes Agent memory provider + standalone plugin (`librarian/`) connecting Hermes to The Librarian 2.0.

- **Tools**: `list_sessions`, `search_sessions`, `read_session`, `query_sessions` (exact parity with `packages/core/src/mcp-server.ts`).
- **Prompt**: authenticated `GET /primer.md` only (zero unsolicited session-start journal injection).
- **Session privacy**: `/librarian-private` toggles capture for this session. Ask the agent to continue a previous Librarian session.
- **Auto-capture**: `sync_turn` + `on_session_end` with client-side secret redaction, `.librarianignore`, failure-aware tool breadcrumbs, deterministic `turn.seq`, and client-side private-mode stripping with anonymous SHA-256 token usage.

Run the Python checks from the repository root:

```sh
pnpm test:hermes
```
