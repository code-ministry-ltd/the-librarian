---
title: "Settings file"
description: "client.json: the one file every Librarian 2.0 part on a machine reads. No environment variables."
---

`librarian install` writes one settings file, and every 2.0 part on the machine reads it: the CLI, the background server and every harness plugin. You never need to add anything to your shell profile.

| System | Where it is |
| --- | --- |
| Linux and macOS | `~/.config/the-librarian/client.json` (or `$XDG_CONFIG_HOME/the-librarian/client.json`) |

The file is private to you (permissions `0600`) because it holds your agent token. Re-running `librarian install` rewrites it and keeps the two switches below.

## Fields

| Field | Written by | Meaning |
| --- | --- | --- |
| `mcpUrl` | installer | Your server's MCP address, such as `http://127.0.0.1:8787/mcp` |
| `token` | installer | The agent token, sent only in the `Authorization` header |
| `machine` | installer (`--machine`) | The label your sessions are filed under. Defaults to the hostname |
| `mode` | installer | `local`, `remote` or `cloud` |
| `dataDir`, `bindHost`, `bindPort` | installer | Where a local server keeps its data and listens |
| `wiredHarnesses` | installer | Which harnesses `librarian update` re-wires |
| `autoSave` | you | Set to `false` to stop automatic capture on this machine, in every harness |
| `allowPrivateMode` | you | Set to `false` to refuse in-conversation private mode on this machine. An organisation's own policy applies as well |

## No environment variables

2.0 reads no `LIBRARIAN_*` environment variables for its settings. Librarian 1.x exports `LIBRARIAN_MCP_URL`, `LIBRARIAN_AGENT_TOKEN`, `LIBRARIAN_DATA_DIR`, `LIBRARIAN_HOST` and `LIBRARIAN_PORT` for its own server, so 2.0 ignores them. That is what lets 1.x and 2.0 run on the same machine.

The one exception is `LIBRARIAN_CONFIG`, which names a different settings file. It is for tests and for running a second profile; you don't need it normally.

If your shell exports `LIBRARIAN_AUTO_SAVE=false` or `LIBRARIAN_ALLOW_PRIVATE_MODE=false` when you run `librarian install` or `librarian update`, the installer copies that opt-out into the file as `autoSave: false` or `allowPrivateMode: false` and says so. After that the variable no longer matters.

Some places still use variables of their own:

- **Hermes:** a URL and token saved with `hermes memory setup` win over this file; Hermes keeps that token in its own secret store under `LIBRARIAN_AGENT_TOKEN`. The provider uses this file only when Hermes has no URL and token of its own. Any opt-out wins, from this file, Hermes's *Auto-Capture Turns*, or `LIBRARIAN_AUTO_SAVE=false` / `LIBRARIAN_ALLOW_PRIVATE_MODE=false` in Hermes's `.env`; those can only turn things off. A machine label set in Hermes wins.
- **Plugin manifests:** the Claude Code plugin's `.mcp.json` and the Antigravity plugin's `mcp_config.json` can only fill in values from environment variables. Use `librarian install` instead, which writes the address and token directly.

## What else is where

| What | Where |
| --- | --- |
| Local server data | `~/.local/share/the-librarian/` |
| Capture state (cursors, cached policy) | `~/.local/state/the-librarian/<harness>/` |
| Claude Code capture scripts | `~/.config/the-librarian/claude-hooks/` |

None of these are inside 1.x's `~/.librarian` folder.

## Windows

2.0 doesn't support Windows yet. It's on the roadmap.
