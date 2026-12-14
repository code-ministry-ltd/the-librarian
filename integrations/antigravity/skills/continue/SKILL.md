---
name: continue
description: Pick up a recent conversation from this or another harness via read_session(mode="resume").
---

# Continue a previous session

Resume work from a recent session captured by any connected harness (Claude Code, Codex, Pi, OpenCode, Antigravity, Hermes, Aeven, or DeepSeek Harness) using the read-only v2 MCP tools.

## 1. List recent sessions

Call `list_sessions` with `limit: 10` and `sort: "newest"`. If the user named a project, harness, or search term, pass that filter (or call `search_sessions` first). If a project-scoped query returns 0 rows, retry without the project filter. If still empty, tell the user no captured sessions were found.

## 2. Present candidates

Show a numbered list with each session's:

- Title (or opening prompt) and optional summary
- Harness, project, and machine
- Date/age and turn count

Ask the user which number to continue from (or "cancel"). If the user already identified an unambiguous session (e.g. `/continue latest` or a specific title), skip straight to step 3.

## 3. Load resume context

Call `read_session` with:

```json
{
  "reads": [{ "session_id": "<chosen-session-id>", "mode": "resume" }]
}
```

This returns the session's opening 1–2 user prompts plus everything since the last compaction (or the trailing ~25 KB of verbatim turns).

## 4. Orient and confirm

Briefly confirm the loaded session (title, harness, `resumed_from` anchor), summarize where the work left off and any unresolved errors/next steps in 3–5 concise bullets, and ask how the user would like to proceed. If deeper history is needed, fetch specific turns with `read_session(mode: "window")`.
