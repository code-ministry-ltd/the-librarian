---
title: Hermes Agent
description: Connect NousResearch Hermes Agent to The Librarian 2.0 (stdlib-only Python memory provider, 4 read-only tools, and client-redacted capture).
---

The Hermes plugin (`integrations/hermes/librarian/`) is a pure Python stdlib memory provider and standalone plugin (`kind: standalone`) exposing The Librarian 2.0's 4 read-only search tools, authenticated `/primer.md` system-prompt block (zero journal injection), `/continue` + `/toggle-private` commands, and client-redacted `sync_turn` auto-capture.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses hermes
```

This writes `$HERMES_HOME/librarian/config.json` (`0600`, non-secret settings) and persists `LIBRARIAN_AGENT_TOKEN` in `$HERMES_HOME/.env` (`0600`).

Alternatively, configure inside Hermes with `hermes memory setup` or the Hermes Web Dashboard.

## Backfill existing `state.db` sessions

```sh
librarian import --harness hermes
```
