---
title: Install & Connect
description: Install The Librarian 2.0 self-hosted on Node 24 LTS or connect to The Librarian Cloud.
---

> The Librarian 2.0 is currently in pre-release development on the `v2` branch. For the current production 1.x installer, see the [v1 install guide](/v1/start-here/install/).

## Requirements (self-hosted)

- **Node.js 24 LTS** (`>=24.0.0`, uses built-in `node:sqlite` with zero native addons or Docker required).
- Optional: **Docker** if you prefer containerised deployment, or **Tailscale** for multi-machine access.

## Quick start (v2 target flow)

```sh
npx @the-librarian/cli install
```

The installer walks you through:

1. Standing up a local Node 24 background service (`systemd --user` / `launchd`), pairing with a remote self-hosted server, or signing in to The Librarian Cloud.
2. Wiring your installed coding harnesses (Claude Code, Codex, OpenCode, Hermes, Pi, Google Antigravity, Aeven, and DeepSeek Harness).
3. Backfilling existing local transcripts and historical token usage with `librarian import`.
