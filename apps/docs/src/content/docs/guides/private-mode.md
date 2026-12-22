---
title: Private mode
description: Pause Librarian capture for the current conversation and resume it later.
---

Wait for the current turn to finish, then enter the command in the conversation.

| Harness | Command |
| --- | --- |
| Claude Code, Codex CLI, OpenCode 1.x, Pi | `!librarian private` |
| OpenCode 2.x terminal, Antigravity CLI, Hermes, Æven, DeepSeek Harness | `/librarian-private` |

Wait for **The Librarian — Privacy is now ON.** before sharing anything private. Run the same command again for **Privacy is now OFF.** Only this conversation changes. A resumed session keeps its setting. A new session starts with capture enabled. For branches of a private Hermes conversation, see [Hermes](/connect/hermes/). Quoting a command in a message has no effect.

While private, The Librarian removes the conversation text, tool calls, project and session ID before upload. Anonymous token counts can still contribute to Usage & Spend. Your harness still sends prompts to its model and may keep its own transcript on disk.

## If the command is unavailable

Run the shell command inside the harness. The CLI refuses to guess the session from the working directory or the most recent transcript. If the shell doesn't supply a unique session ID, privacy stays unchanged. On Unix, check that `~/.local/bin` is on PATH and `librarian --version` reports 2.x. Pi handles the command directly. Hermes requires the general plugin loader in addition to the memory provider. Æven and DeepSeek require a front end with the command registry enabled.

## Historical imports

Keep the privacy records in `~/.local/state/the-librarian/<harness>/privacy/` (or under `$XDG_STATE_HOME`) with the transcripts. For Hermes, keep the profile’s records under `$HERMES_HOME/librarian/privacy/` and any earlier records from the shared state location. These local timestamps let `librarian import` skip private intervals after normal capture resumes. The importer also honors the legacy v1 `[librarian:private=on]` and `[librarian:private=off]` transcript markers: it drops marker turns and every turn from `on` through `off` on the client, keeps public turns before and after, and sends private usage anonymously. If a transcript has neither privacy records nor legacy markers, the importer cannot reconstruct private intervals; exclude known private conversations without either before importing or resuming them.

## When privacy is disabled

A team shelf owner or administrator can disable privacy for the shelf. A local `allowPrivateMode: false` setting also disables it in harnesses other than Hermes. In Hermes, use `LIBRARIAN_ALLOW_PRIVATE_MODE=false` in the profile’s `.env`. The command then refuses to start a new private span. Hermes pauses live capture for an already-private conversation until you turn its private mode off. Hermes imports still honor recorded private intervals. To stop automatic capture, set `autoSave` to `false` in [client settings](/reference/settings/).

## Continue a conversation

Ask your agent “Continue a session from The Librarian.” Give a hint such as a project, date or harness to narrow the list. The agent can load a clear match directly or let you choose from recent sessions.
