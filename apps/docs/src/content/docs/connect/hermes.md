---
title: Hermes Agent
description: Connect NousResearch Hermes Agent to The Librarian 2.0 (stdlib-only Python memory provider, 4 read-only tools, and client-redacted capture).
---

The Hermes plugin (`integrations/hermes/librarian/`) is a pure Python stdlib memory provider and standalone plugin (`kind: standalone`) exposing The Librarian 2.0's 4 read-only search tools, authenticated `/primer.md` system-prompt block (zero journal injection), `/librarian-private` commands, and client-redacted `sync_turn` auto-capture.

## Setup

Configure the provider inside Hermes: run `hermes memory setup` (or use the Hermes Web Dashboard), choose "librarian", and enter your Librarian `/mcp` URL and agent token. Hermes keeps the token in its own secret store.

If you also use other harnesses, `npx @the-librarian/cli@stable install --harnesses hermes` writes The Librarian's [settings file](/reference/settings/) instead, and writes nothing into Hermes. The provider uses that file only when Hermes has no URL and token of its own; settings saved in Hermes always win.

Either way, any opt-out wins: turning off *Auto-Capture Turns* in Hermes, `autoSave: false` in the settings file, or `LIBRARIAN_AUTO_SAVE=false` in Hermes's `.env` (as 1.x advised) stops capture. `LIBRARIAN_ALLOW_PRIVATE_MODE=false` there, or `allowPrivateMode: false` in the settings file, refuses private mode.

Hermes stores the token as `LIBRARIAN_AGENT_TOKEN` in its `.env`. If that line is missing, Hermes falls back to the same name in your shell, which Librarian 1.x exports, so save the token in Hermes when the two versions share a machine.

## Backfill existing `state.db` sessions

```sh
librarian import --harness hermes
```

## Session controls

Use `/librarian-private` to toggle [privacy](/guides/private-mode/) for this session. To resume past work, ask “Continue a session from The Librarian.”
