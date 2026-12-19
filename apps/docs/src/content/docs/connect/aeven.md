---
title: Aeven (Cordis)
description: Connect Aeven to The Librarian 2.0 via @the-librarian/cordis-plugin (native Streamable HTTP MCP, primer injection, and in-process capture).
---

Aeven connects to The Librarian 2.0 via the `@the-librarian/cordis-plugin` bundle (`cordis.avn.patch.yml`), which mounts `@aeven/mcp-client` for the 4 read-only v2 search tools alongside in-process `session/event` capture, `/librarian-private`.

## Setup

1. Run the CLI installer:

```sh
npx @the-librarian/cli@stable install --harnesses aeven
```

2. Add `@the-librarian/cordis-plugin@stable` (plain `@the-librarian/cordis-plugin` is 1.x) to your Aeven bundle (its `avn.bundle.patch` points to `cordis.avn.patch.yml`, which sets `harness: aeven`, `injectPrimer: true`, and `X-Librarian-Harness: aeven`).

The bundle patch reads your server and token from the [settings file](/reference/settings/) the installer wrote, so there is nothing to add to your shell profile.

## Backfill existing Aeven sessions

```sh
librarian import --harness aeven
```

## Session controls

Use `/librarian-private` to toggle [privacy](/guides/private-mode/) for this session. To continue a past conversation, ask “Continue a session from The Librarian.”
