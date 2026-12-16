# Slash command contract — `/continue` and `/toggle-private`

The Librarian 2.0 has two user-facing slash commands. They are sugar: everything they do can also be asked for in plain language, and the primer and tool descriptions carry the same behaviour. They must behave identically in every harness (AGENTS.md house rule 6). The 1.x commands `/handoff` and `/takeover` no longer exist; `/continue` replaces them.

| Harness | `/continue` | `/toggle-private` | Defined in |
|---|---|---|---|
| Claude Code | command | command | `integrations/claude/commands/` |
| OpenCode | command | command | `integrations/opencode/commands/` |
| Google Antigravity | skill | skill | `integrations/antigravity/skills/` |
| Pi | native command | native command | `integrations/pi/extensions/librarian/commands.ts` |
| Hermes | native command | native command | `integrations/hermes/librarian/commands.py` |
| Aeven, DeepSeek Harness | `ctx.commands` | `ctx.commands` | `integrations/cordis/src/commands.ts` |
| Codex | plain language | `[librarian:private=on]` marker or plain language | no command system |

## `/continue`

Resume a recent session captured by any harness. Read-only: it only calls the search tools.

1. `list_sessions` (`limit: 10`, `sort: "newest"`), with any project or harness filter the user gave (or `search_sessions` first if they gave a search term); if a project-filtered list is empty, retry without the filter.
2. Show a numbered list (title or opening prompt, harness, project, machine, age, turn count) and ask which to continue. Skip the question when the user already named one unambiguously (for example `/continue latest`).
3. `read_session` with `{"reads": [{"session_id": "<id>", "mode": "resume"}]}`: the opening 1–2 user prompts plus everything since the last compaction, or the trailing ~25 KB.
4. Confirm the session, summarise where it left off in 3–5 bullets, and ask how to proceed. Fetch more with `read_session(mode: "window")` if needed.

## `/toggle-private`

Flip private mode for the rest of the conversation. Pure in-context: no tool call and no server state. Capture hooks read the marker.

- **On:** the reply carries `[librarian:private=on]`. From then on, capture hooks strip all prose, tool calls, the project name and the real session id on the user's machine before upload; only anonymous token counts are sent. The search tools stay available, and search requests still reach the server's request log.
- **Off:** the reply carries `[librarian:private=off]`. Capture resumes from that turn; skipped turns are never uploaded later.
- **Default:** off. The most recent marker in the conversation wins, so the agent re-emits it if compaction drops it.
- **Refusal:** when private mode is disabled, the command emits no marker and replies with the refusal, word for word:
  - on an organisation shelf whose policy disallows it (read from `GET /shelf/policy`): *"Sorry, your organisation owner has not allowed private mode for this shelf. This session will continue to be logged."*
  - on a machine whose settings file has `allowPrivateMode: false`: *"Private mode is disabled on this machine (`allowPrivateMode: false` in The Librarian's client.json). This session will continue to be logged."*

The shared refusal strings and policy helpers live in `integrations/_shared/capture-helpers.mjs` (copied byte-identical into each JavaScript integration) and `integrations/hermes/librarian/privacy.py`. User documentation: [Private mode](../apps/docs/src/content/docs/guides/private-mode.md).
