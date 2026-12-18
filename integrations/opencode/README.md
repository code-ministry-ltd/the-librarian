# The Librarian 2.0 — OpenCode Integration

Connects OpenCode to your Librarian 2.0 server (self-hosted or Cloud):

- **4 read-only MCP tools** (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
- **Byte-stable Primer delivery** via `experimental.chat.system.transform` (`GET /primer.md` cached once per session for prompt-cache stability — zero unsolicited session-start journal injection).
- **Automatic client-redacted capture** at the end of an execution on OpenCode 2.x. The 1.x adapter uses `chat.message` and `session.idle`. Both capture prose, tool outcomes, compaction markers, and usage.
- **Session privacy**: use `/librarian-private` in the 2.x terminal or `!librarian private` on 1.x. Ask the agent to continue a previous Librarian session.

Install via `npx @the-librarian/cli@stable install`.
