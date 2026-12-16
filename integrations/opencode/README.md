# The Librarian 2.0 — OpenCode Integration

Connects OpenCode to your Librarian 2.0 server (self-hosted or Cloud):

- **4 read-only MCP tools** (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
- **Byte-stable Primer delivery** via `experimental.chat.system.transform` (`GET /primer.md` cached once per session for prompt-cache stability — zero unsolicited session-start journal injection).
- **Automatic client-redacted capture** via `chat.message` and `session.idle` (serialized per session, waiting for in-flight tools before advancing cursor): captures prose, failure-aware `type: "tool"` breadcrumbs, `info.summary` compaction markers, and assistant `info.tokens` / `modelID` / `providerID` / `cost`.
- **Slash commands**: `/toggle-private` (client-side private-mode stripping) and `/continue` (`list_sessions` → `read_session(mode: "resume")`).

Install via `npx @the-librarian/cli@next install`.
