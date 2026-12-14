---
title: Install & Connect
description: Install The Librarian 2.0 self-hosted on Node 24 LTS, pair over Tailscale, or connect to The Librarian Cloud.
---

> The Librarian 2.0 is currently in pre-release on the `v2` branch. For the frozen 1.x installer, see the [v1 install guide](/v1/start-here/install/).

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
npx @the-librarian/cli install --remote http://marvin.tailnet.ts.net:8787 --pair-code XXXX-XXXX
```

## Connect to The Librarian Cloud

```sh
npx @the-librarian/cli install --cloud
```

Browser device-login authenticates the machine cleanly with zero manual token copy-paste.

## Backfill existing transcripts & token stats

```sh
librarian import
```

Imports historical turns, failure-aware tool breadcrumbs, compaction markers, and token usage from all 8 harnesses on the current machine (redacting secrets and honouring `.librarianignore` and private spans).

## Migrating from Librarian 1.x

```sh
librarian import-v1 /path/to/old-librarian-data
```

Exports active 1.x memories into a redacted markdown file so you can optionally fold durable preferences into your ≤2 KB Global `AGENTS.md` primer, then run `librarian import` to backfill full lossless v2 transcripts. See the [CLI reference](/reference/cli/) for every flag.
