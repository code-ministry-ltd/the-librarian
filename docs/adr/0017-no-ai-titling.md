# ADR 0017: Name sessions from the transcript, not with an AI model

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

2.0 and 2.1 could send a sample of each session to an AI model to get a title and a two-line summary. It was off by default on self-hosted servers, which needed a model address and key, and on by default in the Cloud, where it used Workers AI.

It added cost, complexity and privacy concerns for almost no benefit. In the Cloud, we found no way to keep Workers AI in the EU.

## Decision

Remove AI titling from the server, the dashboard and the Cloud.

A session's name is, in order:

1. The title in its transcript, if the harness writes one. A name the user chose beats one the harness generated.
2. The start of the first user message. A slash command counts only if it carries a request.

A session that has ever been private never sends a title, because a title can describe any part of it. The client enforces this, and import honours the older `[librarian:private=on]` markers too.

## Consequences

- No Librarian server calls an AI model.
- Only Claude Code's titles are read so far. Other harnesses use the first message until their adapters send `title`.
- Titles and summaries already stored stay, and stay searchable, until a session is re-imported with changes, which replaces it.
- `librarian import` adds transcript titles to sessions captured before this change.
- The `summary` and `settled_at` columns stay in the schema, so nothing needs migrating.
- An old titling model in `config.json`, which may include an API key, is deleted when the server starts.
