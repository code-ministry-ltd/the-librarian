---
title: Private mode
description: Keep a stretch of a conversation off your shelf with /toggle-private, and how organisation shelves can disable it.
---

Private mode keeps part of a conversation off your Librarian shelf. Run `/toggle-private` (or include `[librarian:private=on]` in a message) and, from that turn on, your harness's capture hook strips **all prose, tool calls, the project name, and the real session ID on your machine**, before anything is uploaded. Only anonymous token counts (model, tokens, cost) are sent, so your Usage & Spend charts stay accurate. Run `/toggle-private` again (or send `[librarian:private=off]`) to resume normal capture. Turns skipped while private are never uploaded later.

Mentioning the literal `[librarian:private=on]` marker anywhere in a turn switches private mode on, even when you are only talking about it.

To turn capture off entirely on one machine, add `"autoSave": false` to its [settings file](/reference/settings/). To make a machine refuse private mode, add `"allowPrivateMode": false`: `/toggle-private` then replies that private mode is disabled on this machine.

## Organisation shelves

On Librarian Cloud, each account has exactly one shelf. A personal account has its own shelf. A team member's account captures to the organisation's shared shelf. An organisation owner or admin can turn private mode off for that shelf (`allow_private_mode: false`) so that every work session is recorded.

When private mode is off for your shelf:

- At session start your harness reads the shelf's policy from `GET /shelf/policy` and tells the agent that private mode is disabled by your organisation.
- `/toggle-private` is refused with: *"Sorry, your organisation owner has not allowed private mode for this shelf. This session will continue to be logged."* Nothing is stripped, and you can decide whether to carry on.
- Capture hooks ignore the private-mode marker, and the server stores every turn in full even if a marker slips through.
- Every harness caches the policy on disk. If the server can't be reached at session start, the harness uses the last policy it saw for your account.
- `librarian import` reads the same policy and imports past private-mode stretches in full.

A modified client could still strip content before uploading. If an already-stripped private delta reaches such a shelf, the server keeps what it received (the token counts) and records a content-free **capture gap**: who, which harness and machine, and when. Owners and admins can see it. The server never rejects the upload.

Self-hosted servers are always personal shelves, and private mode is always allowed there.
