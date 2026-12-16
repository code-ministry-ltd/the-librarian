---
title: DeepSeek Harness (Cordis)
description: Connect DeepSeek Harness to The Librarian 2.0 via @the-librarian/cordis-plugin (native dsh-mcp-client wiring and in-process capture).
---

DeepSeek Harness (`dsh`) shares the `@the-librarian/cordis-plugin` bundle (`cordis.dsh.patch.yml`), mounting `@deepseek-ai/dsh-mcp-client` for the 4 read-only v2 search tools (injecting the v2 primer natively via MCP `initialize.instructions`, so `injectPrimer` defaults to `false`), `/continue` + `/toggle-private`, and fail-soft in-process capture.

## Setup

1. Run the CLI installer and source the generated environment file:

```sh
npx @the-librarian/cli@next install --harnesses deepseek-harness
source ~/.config/the-librarian/env.sh
```

2. Add `@the-librarian/cordis-plugin@next` (the 2.0 beta; plain `@the-librarian/cordis-plugin` is 1.x) to your DeepSeek Harness bundle (`dsh.bundle.patch` points to `cordis.dsh.patch.yml`).

## Backfill existing DeepSeek Harness sessions

```sh
librarian import --harness deepseek-harness
```
