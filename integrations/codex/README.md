# The Librarian 2.0 — Codex Integration

Connects OpenAI Codex CLI to your Librarian 2.0 server (self-hosted or Cloud):

- **4 read-only MCP tools** (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`).
- **Primer delivery** on `SessionStart` (`GET /primer.md`, fail-soft to static fallback — zero unsolicited session-start journal injection).
- **Automatic client-redacted capture** on `UserPromptSubmit`, `Stop`, and `SessionEnd`: captures canonical user/assistant prose, failure-aware tool breadcrumbs (`function_call` / `custom_tool_call` / `mcp_tool_call_end` / `patch_apply_end`), `context_compacted` markers, and OpenAI token usage (`token_count` with `input_uncached = input_tokens - cached_input_tokens` and `model` from `turn_context` / `session_meta`).
- **Client-side private mode**: `[librarian:private=on]` strips all prose, tool calls, project names, and real `session_id`s client-side before upload while shipping anonymous token counts unless disabled by org policy.

Install via `npx @the-librarian/cli@next install` (requires `codex_hooks = true` under `[features]` in `~/.codex/config.toml`).
