---
title: Hermes Agent
description: Connect NousResearch Hermes Agent to The Librarian 2.0 (stdlib-only Python memory provider, 4 read-only tools, and client-redacted capture).
---

The Hermes plugin (`integrations/hermes/librarian/`) is a pure Python stdlib memory provider and standalone plugin (`kind: standalone`) exposing The Librarian 2.0's 4 read-only search tools, authenticated `/primer.md` system-prompt block (zero journal injection), `/continue` + `/toggle-private` commands, and client-redacted `sync_turn` auto-capture.

## Setup

Configure the provider inside Hermes: run `hermes memory setup` (or use the Hermes Web Dashboard), choose "librarian", and enter your Librarian `/mcp` URL and agent token. Hermes keeps the token in its own secret store.

If you also use other harnesses, `npx @the-librarian/cli@next install --harnesses hermes` writes The Librarian's [settings file](/reference/settings/) instead, and writes nothing into Hermes. The provider uses that file only when Hermes has no URL and token of its own; settings saved in Hermes always win.

Either way, turning capture off in Hermes (*Auto-Capture Turns*) or with `autoSave: false` in the settings file stops capture.

## Backfill existing `state.db` sessions

```sh
librarian import --harness hermes
```
