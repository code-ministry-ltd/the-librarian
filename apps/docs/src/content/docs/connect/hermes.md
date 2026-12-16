---
title: Hermes Agent
description: Connect NousResearch Hermes Agent to The Librarian 2.0 (stdlib-only Python memory provider, 4 read-only tools, and client-redacted capture).
---

The Hermes plugin (`integrations/hermes/librarian/`) is a pure Python stdlib memory provider and standalone plugin (`kind: standalone`) exposing The Librarian 2.0's 4 read-only search tools, authenticated `/primer.md` system-prompt block (zero journal injection), `/continue` + `/toggle-private` commands, and client-redacted `sync_turn` auto-capture.

## Automatic setup (recommended)

```sh
npx @the-librarian/cli@next install --harnesses hermes
```

The provider reads the server and token from the [settings file](/reference/settings/), so the installer writes nothing into Hermes. Choose "librarian" as your memory provider in `hermes memory setup` if it isn't already. Without a settings file (for example, if you only use Hermes), `hermes memory setup` can store the `/mcp` URL and token in Hermes instead.

Alternatively, configure inside Hermes with `hermes memory setup` or the Hermes Web Dashboard.

## Backfill existing `state.db` sessions

```sh
librarian import --harness hermes
```
