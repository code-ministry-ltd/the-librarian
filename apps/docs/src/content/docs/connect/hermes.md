---
title: Hermes Agent
description: Connect NousResearch Hermes Agent to The Librarian 2.0 (stdlib-only Python memory provider, 4 read-only tools, and client-redacted capture).
---

The Hermes plugin (`integrations/hermes/librarian/`) is a pure Python stdlib memory provider and standalone plugin (`kind: standalone`) exposing The Librarian 2.0's 4 read-only search tools, authenticated `/primer.md` system-prompt block (zero journal injection), `/librarian-private` commands, and client-redacted `sync_turn` auto-capture.

## Setup

In each Hermes profile, run `hermes memory setup`, choose "librarian", and enter the Librarian `/mcp` URL and agent token for the shelf you want to use. You can also configure the provider in the Hermes Web Dashboard. Hermes saves the token as `LIBRARIAN_AGENT_TOKEN` in the profile's secret store. A token inherited from the shell cannot configure a profile. Set an optional machine label in Hermes; the hostname is the default.

By default a profile sends the same metadata as the 1.x plugin: the conversation, token usage, and the git repository name as the project. Turn on *Share Machine and Tool Details* (`share_metadata`) in a profile to also send a machine label (the hostname unless you set one), tool names and outcomes with a short error category, and the folder name as the project outside a git repository. Profiles upgraded from 1.x keep this off until you turn it on.

`npx @the-librarian/cli@stable install --harnesses hermes` writes the machine-wide [settings file](/reference/settings/). Configure each Hermes profile separately to select its shelf and credentials.

Turning off *Auto-Capture Turns* in Hermes, setting `LIBRARIAN_AUTO_SAVE=false` in that profile's `.env`, or setting `autoSave: false` in the machine-wide file stops automatic capture. A team shelf owner or admin can disable private mode. The profile can also disable it with `LIBRARIAN_ALLOW_PRIVATE_MODE=false` in its `.env`. Team policy cannot force local auto-capture on.

## Backfill existing `state.db` sessions

```sh
librarian import --harness hermes
```

## Session controls

Use `/librarian-private` to toggle [privacy](/guides/private-mode/) for this session. To continue a past conversation, ask “Continue a session from The Librarian.”

Hermes stores each profile's privacy timestamps under `$HERMES_HOME/librarian/privacy/` and per-session capture progress under `$HERMES_HOME/librarian-plugin/capture/`. The importer honors these records and timestamps from the previous shared state location. Live capture also honors private conversations carried over from version 1.54.6. Use `/librarian-private` in that conversation to end the private span and resume capture for future messages. If private mode is disabled while a conversation is already private, capture pauses until you turn private mode off for that conversation.

A conversation branched from a private one with `/branch` in the Hermes CLI stays private, as does one that gets a new ID when Hermes compresses its context automatically. Hermes doesn’t tell plugins about the original conversation when you branch in its desktop app or a messaging gateway, or when you run `/compress` in a gateway with in-place compaction turned off. In those cases, use `/librarian-private` in the new conversation before sharing anything private.

In private mode, automatic capture strips conversation content, tool calls, the project name, and the real session ID before upload. The usage-only upload includes token data, timestamps, model, harness, and an anonymized event ID, plus the machine label if the profile shares it. It authenticates with the profile's agent token.
