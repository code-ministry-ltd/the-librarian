# The Librarian 2.0 — Pi Extension (`@the-librarian/pi-extension`)

Connects Pi (`@earendil-works/pi-coding-agent`) to your Librarian 2.0 server with zero runtime npm dependencies beyond `typebox`:

- **4 sacred read-only MCP tools** registered natively via `pi.registerTool` (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`), pinned mechanically against `@the-librarian/core`.
- **Primer delivery** via `before_agent_start` (`GET /primer.md` with Bearer auth, cached once per process, fail-soft to static fallback — zero unsolicited session-start journal injection).
- **Client-redacted automatic capture** (`agent_end`): captures user/assistant prose, failure-aware `toolCall`/`toolResult` breadcrumbs, compaction markers, and Pi assistant `usage` (`input`, `cacheRead`, `cacheWrite`, `output`, `cost.total`) + `model` + `provider`.
- **Slash commands**: `/toggle-private` (client-side private-mode stripping) and `/continue` (`list_sessions` → `read_session(mode: "resume")`).

Run `npx @the-librarian/cli@next install --harnesses pi`. The extension reads the server URL and token from The Librarian's settings file (`~/.config/the-librarian/client.json`; `LIBRARIAN_CONFIG` names another), never from the `LIBRARIAN_MCP_URL` / `LIBRARIAN_AGENT_TOKEN` that Librarian 1.x exports.
