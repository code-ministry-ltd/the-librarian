---
name: toggle-private
description: Toggle in-conversation Librarian private mode (client-side stripping, no server state).
---

# Toggle private mode

Flip the in-conversation private-mode marker. **Pure in-context** — no MCP call, no server flag.

## Contract

- **`[librarian:private=on]`** — capture hooks strip all prose, tool calls, project names, and real `session_id`s **client-side** before upload. Anonymous token counts (`is_private: true`, no prose/project/session ID) continue. On an organisation shelf whose admin has disabled private mode (`allow_private_mode: false`), private mode cannot be turned on: everything is captured. The 4 read-only search tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`) remain available — note that search requests reach the Librarian server's request logs if the user asks.
- **`[librarian:private=off]`** — normal automatic transcript capture resumes forward-only; previously skipped private turns are never retroactively uploaded.
- **Default when no marker is present:** OFF.

## Behaviour

0. If your session context says **Librarian private mode is disabled** (by your organisation, or on this machine), do not emit any marker. Reply exactly with the refusal given there and stop. On an organisation shelf it is: "Sorry, your organisation owner has not allowed private mode for this shelf. This session will continue to be logged." (Capture hooks ignore the marker in that case anyway.)
1. Scan the conversation for the most recent `[librarian:private=on]` or `[librarian:private=off]` marker.
2. Emit the inverse state in your reply, including the exact machine token so capture hooks detect the boundary and so you can re-emit it if compaction drops earlier messages:
   - **ON:** `Private mode → ON` followed by: `[librarian:private=on]` — subsequent turns, tool calls, project names, and session IDs are stripped client-side before upload until explicitly toggled off. Read-only search tools remain available.
   - **OFF:** `Private mode → OFF` followed by: `[librarian:private=off]` — normal automatic transcript capture resumed forward-only.
3. Confirm with a single concise line.
