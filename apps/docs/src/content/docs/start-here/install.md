---
title: Install & Connect
description: Install The Librarian 2.0 self-hosted on Node 24 LTS, pair over Tailscale, or connect to The Librarian Cloud.
---

> Coming from 1.x? Read [Upgrading from 1.x (or staying on v1)](/start-here/upgrading-from-v1/) first. 1.x servers from 1.54.9 on never update themselves to 2.0; older ones need care.

## Requirements (self-hosted)

- **Node.js 24 LTS** (`>=24.0.0`, uses built-in `node:sqlite` with zero native addons or Docker required).
- Optional: **Docker** (`--docker`) if you prefer a containerised deployment, or **Tailscale** for multi-machine pairing.

## Quick start (self-hosted local daemon)

```sh
npx @the-librarian/cli install
```

This sets up `<data-dir>/config.json` (`0600`), installs a native Node 24 background service (`systemd --user` on Linux or `launchd` on macOS), detects Tailscale (printing a ready-to-paste pairing command for other machines), and wires all detected agent harnesses automatically.

## Pair a second machine over Tailscale

```sh
npx @the-librarian/cli install --remote http://<host>.<tailnet>.ts.net:8787 --pair-code XXXX-XXXX
```

## Connect to The Librarian Cloud

```sh
npx @the-librarian/cli install --cloud
```

Browser device-login authenticates the machine cleanly with zero manual token copy-paste. See [Cloud & Teams](/guides/cloud-and-teams/) for accounts, team shelves and billing.

## Backfill existing transcripts & token stats

```sh
librarian import
```

Imports historical turns, failure-aware tool breadcrumbs, compaction markers, and token usage from all 8 harnesses on the current machine (redacting secrets and honouring `.librarianignore` and private spans).

## Migrating from Librarian 1.x

See [Upgrading from 1.x](/start-here/upgrading-from-v1/): backfill transcripts with `librarian import`, and export your 1.x memories with `librarian import-v1` to fold the durable ones into your primer. The [CLI reference](/reference/cli/) lists every flag.
