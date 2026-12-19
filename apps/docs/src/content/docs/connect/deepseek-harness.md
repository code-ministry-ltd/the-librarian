---
title: DeepSeek Harness (Cordis)
description: Connect DeepSeek Harness to The Librarian 2.0 via @the-librarian/cordis-plugin (native dsh-mcp-client wiring and in-process capture).
---

DeepSeek Harness (`dsh`) shares the `@the-librarian/cordis-plugin` bundle (`cordis.dsh.patch.yml`), mounting `@deepseek-ai/dsh-mcp-client` for the 4 read-only v2 search tools (injecting the v2 primer natively via MCP `initialize.instructions`, so `injectPrimer` defaults to `false`), `/librarian-private`, and fail-soft in-process capture.

## Setup

1. Run the CLI installer:

```sh
npx @the-librarian/cli@stable install --harnesses deepseek-harness
```

2. Add `@the-librarian/cordis-plugin@stable` (plain `@the-librarian/cordis-plugin` is 1.x) to your DeepSeek Harness bundle (`dsh.bundle.patch` points to `cordis.dsh.patch.yml`).

The bundle patch reads your server and token from the [settings file](/reference/settings/) the installer wrote, so there is nothing to add to your shell profile.

## Backfill existing DeepSeek Harness sessions

```sh
librarian import --harness deepseek-harness
```

## Session controls

Use `/librarian-private` to toggle [privacy](/guides/private-mode/) for this session. To continue a past conversation, ask “Continue a session from The Librarian.”
