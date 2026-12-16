# The Librarian 2.0 — Claude Code Integration

Connects Claude Code to your Librarian 2.0 server (self-hosted or Cloud):

- **4 read-only MCP tools** via `.mcp.json` (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
- **Primer delivery** on `SessionStart` (`GET /primer.md`, fail-soft to static fallback — zero unsolicited session-start journal injection).
- **Automatic client-redacted capture** on `UserPromptSubmit`, `Stop`, and `SessionEnd`: captures user/assistant prose, failure-aware tool breadcrumbs (~2 KB stderr/error tail on failures), compaction markers (`role: "compaction"`), and per-step Anthropic token usage (`message.model`, cache hit/miss/write/output, deduplicated by `message.id`).
- **Client-side private mode (`/toggle-private`)**: `[librarian:private=on]` strips all prose, tool calls, project names, and real `session_id`s client-side before upload while anonymous token counts continue unless an org admin disables private mode (`allow_private_mode: false`).
- **Cross-harness continuation (`/continue`)**: lists recent sessions and loads verbatim resume context via `read_session(mode: "resume")`.

Install via `npx @the-librarian/cli@next install`, which copies these scripts to `~/.config/the-librarian/claude-hooks/` and adds them to `~/.claude/settings.json` with `--client-config` and `--state-dir`. The scripts read the server URL and token only from The Librarian's settings file (`client.json`), never from the `LIBRARIAN_MCP_URL` / `LIBRARIAN_AGENT_TOKEN` that 1.x exports. Run as a Claude Code plugin, the same scripts take no arguments and use the default settings file and `$CLAUDE_PLUGIN_DATA`. `.mcp.json` still uses those variables for the plugin's MCP server, since a plugin manifest can't read a file.
