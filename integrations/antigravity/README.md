# The Librarian 2.0 — Antigravity Integration

Connects Google Antigravity to your Librarian 2.0 server (self-hosted or Cloud):

- **4 read-only MCP tools** via `mcp_config.json` (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
- **Primer delivery** on `SessionStart` (`GET /primer.md` via `injectSteps`, fail-soft to static fallback — zero unsolicited session-start journal injection).
- **Automatic client-redacted capture** on `Stop`: prefers untruncated `transcript_full.jsonl`, unwraps `<USER_REQUEST>`, captures failure-aware tool breadcrumbs, fails closed on `truncated_fields: ["content"]`, and extracts optional Gemini/OpenAI token usage with cache-miss math.
- **Session privacy**: choose `/librarian-private` from the slash menu and wait for the confirmation. Ask the agent to continue a previous Librarian session.

Install via `npx @the-librarian/cli@stable install`.
