---
title: "Settings file"
description: "Machine-wide Librarian 2.0 settings."
---

`librarian install` writes the settings file for the CLI, the background server, and harness plugins. [Hermes](/connect/hermes/) uses its own profile settings and honors the machine-wide capture stop. You never need to add anything to your shell profile.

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
| `allowPrivateMode` | you | Set to `false` to refuse in-conversation private mode on this machine in harnesses other than Hermes. An organisation's own policy applies as well |

## No environment variables

2.0 reads no `LIBRARIAN_*` environment variables for its settings. Librarian 1.x exports `LIBRARIAN_MCP_URL`, `LIBRARIAN_AGENT_TOKEN`, `LIBRARIAN_DATA_DIR`, `LIBRARIAN_HOST` and `LIBRARIAN_PORT` for its own server, so 2.0 ignores them. That is what lets 1.x and 2.0 run on the same machine.

The one exception is `LIBRARIAN_CONFIG`, which names a different settings file. It is for tests and for running a second profile; you don't need it normally.

If your shell exports `LIBRARIAN_AUTO_SAVE=false` or `LIBRARIAN_ALLOW_PRIVATE_MODE=false` when you run `librarian install` or `librarian update`, the installer copies that opt-out into the file as `autoSave: false` or `allowPrivateMode: false` and says so. After that the variable no longer matters.

Some places still use variables of their own:

- **Hermes:** Run `hermes memory setup` in each profile to select its Librarian URL and agent token. Set the optional machine label there; the profile sends it only after you turn on *Share Machine and Tool Details*. `librarian import --harness hermes` doesn't read that setting: it sends the machine label, folder-name projects and tool breadcrumbs for imported sessions. The Hermes plugin only reads `autoSave: false` from this file to stop automatic capture. It also honors the profile’s *Auto-Capture Turns* setting and `LIBRARIAN_AUTO_SAVE=false` or `LIBRARIAN_ALLOW_PRIVATE_MODE=false` in its `.env`.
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
