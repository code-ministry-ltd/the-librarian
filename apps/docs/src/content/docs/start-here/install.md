---
title: Install & Connect
description: Install The Librarian 2.0 self-hosted on Node 24 LTS, pair over Tailscale, or connect to The Librarian Cloud.
banner:
  content: The Librarian 2.0 is in beta. It may change a lot, or be dropped. Install it with <code>npx @the-librarian/cli@next install</code>; 1.x is unaffected.
---

> **2.0 is a beta.** It installs from npm's `next` tag (`@the-librarian/cli@next`). Plain `@the-librarian/cli` is still 1.x. Try it on a machine that doesn't run 1.x: on the same machine the two share `LIBRARIAN_MCP_URL` / `LIBRARIAN_AGENT_TOKEN`, so some harnesses would talk to the wrong server. Coming from 1.x? Read [1.x and the 2.0 beta](/start-here/upgrading-from-v1/) first.

## Requirements (self-hosted)

- **Node.js 24 LTS** (`>=24.0.0`; it uses the built-in `node:sqlite`, so there are no native add-ons and no Docker).
- Optional: **Tailscale** for multi-machine pairing.

## Quick start (self-hosted local daemon)

```sh
npx @the-librarian/cli@next install
```

This sets up `<data-dir>/config.json` (`0600`), installs a native Node 24 background service (`systemd --user` on Linux or `launchd` on macOS), detects Tailscale (printing a ready-to-paste pairing command for other machines), and wires all detected agent harnesses automatically.

## Pair a second machine over Tailscale

```sh
npx @the-librarian/cli@next install --remote http://<host>.<tailnet>.ts.net:8787 --pair-code XXXX-XXXX
```

## Connect to The Librarian Cloud

```sh
npx @the-librarian/cli@next install --cloud
```

Browser device-login authenticates the machine cleanly with zero manual token copy-paste. See [Cloud & Teams](/guides/cloud-and-teams/) for accounts, team shelves and billing.

## Backfill existing transcripts & token stats

```sh
librarian import
```

Imports historical turns, failure-aware tool breadcrumbs, compaction markers, and token usage from all 8 harnesses on the current machine (redacting secrets and honouring `.librarianignore` and private spans).

## Coming from Librarian 1.x

See [1.x and the 2.0 beta](/start-here/upgrading-from-v1/): what changed, why 1.x is unaffected, and how to try the beta alongside it. Backfill transcripts with `librarian import`. The [CLI reference](/reference/cli/) lists every flag.
