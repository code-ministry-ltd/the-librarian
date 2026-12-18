---
title: Private mode
description: Pause Librarian capture for the current conversation and resume it later.
---

Wait for the current turn to finish, then enter the command in the conversation.

| Harness | Command |
| --- | --- |
| Claude Code, Codex CLI, OpenCode, Pi, Antigravity CLI | `!librarian private` |
| Hermes, Æven, DeepSeek Harness | `/librarian-private` |

Wait for **The Librarian — Privacy is now ON.** before sharing anything private. Run the same command again for **Privacy is now OFF.** Only this conversation changes. A resumed session keeps its setting. A new session starts with capture enabled. Quoting a command in a message has no effect.

While private, The Librarian removes the conversation text, tool calls, project and session ID before upload. Anonymous token counts can still contribute to Usage & Spend. Your harness still sends prompts to its model and may keep its own transcript on disk.

## If the command is unavailable

Run the shell command inside the harness. The CLI refuses to guess the session from the working directory or the most recent transcript. If the shell doesn't supply a unique session ID, privacy stays unchanged. On Unix, check that `~/.local/bin` is on PATH and `librarian --version` reports 2.x. Pi handles the command directly. Hermes requires the general plugin loader in addition to the memory provider. Æven and DeepSeek require a front end with the command registry enabled.

## Historical imports

Keep the privacy records in `~/.local/state/the-librarian/<harness>/privacy/` (or under `$XDG_STATE_HOME`) with the transcripts. These local timestamps let `librarian import` skip private intervals after normal capture resumes. If you copy transcripts without those records, the importer cannot reconstruct the intervals. When you upgrade from an earlier beta, automatic transcript replay skips messages from before the upgrade. Earlier betas only recorded privacy in conversation text. After upgrading, import skips sessions that may predate these records. Exclude any previously private histories without local records before using `librarian import --include-legacy`.

## When privacy is disabled

A team administrator can disable privacy for the shelf. A local `allowPrivateMode: false` setting also disables it. The command then refuses the change and the client captures all turns, including on import. To stop automatic capture, set `autoSave` to `false` in [client settings](/reference/settings/).

## Continue a conversation

Ask your agent “Continue a session from The Librarian.” Give a hint such as a project, date or harness to narrow the list. The agent can load a clear match directly or let you choose from recent sessions.
