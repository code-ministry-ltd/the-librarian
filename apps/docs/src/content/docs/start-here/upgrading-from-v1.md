---
title: For 1.x users
description: Stay on The Librarian 1.x or move your Markdown vault to a side-by-side 2.0 installation.
---

You can keep using The Librarian 1.x. The 1.x CLI, Docker image and existing Claude Code marketplace plugin stay on 1.x. The [1.x documentation](/v1/) remains available.

## What changes in 2.0

1.x collects curated memories, references, handoffs and journal entries in a Markdown vault. 2.0 archives conversations and token usage from supported AI agent harnesses. That includes writing, research, planning, coding, and everyday questions. It gives your agents four read-only tools to search and resume sessions. You can also import a 1.x vault as searchable documents. Its notes remain available, including the text of handoffs and journal entries. 2.0 uses conversational session resume in place of the old handoff workflow.

## Move your vault to 2.0

1. On 1.54.10 or later, open **Vault → Download vault** to save a Markdown ZIP. You can also run `librarian export --vault` on the 1.x server.
2. Install 2.0 beside 1.x with `npx @the-librarian/cli@stable install`. Follow the [install guide](/start-here/install/) to start the new server. The original server and vault stay in place. Back up the settings files of any harness you plan to move. Choose which harnesses to connect when the installer asks, or select none if you only want to try the dashboard.
3. In the 2.0 dashboard, open **Settings & Connect → Import 1.x Vault** and upload the ZIP.
4. Open **Sessions → Documents** to find your Markdown grouped by its original vault folders. If the import reports an oversized file, split that Markdown file, rebuild the ZIP and retry the whole upload. The failed upload is rolled back.

To bring in past conversations from your agent's own history, run `npx @the-librarian/cli@stable import` separately on each machine where those transcripts live.

## Switch your agents when you're ready

- **Codex** stays on 1.x until you rerun the 2.0 install command with `--switch-codex` and select Codex. Include the same server or pairing options you used for that machine.
- **Claude Code** can use both versions. The 2.0 installer adds its own hooks and MCP connection. Your existing 1.x marketplace plugin can stay installed.
- **Pi, OpenCode and Antigravity** share connection settings between versions. Select them in the 2.0 installer when you're ready to switch them.

To switch a harness back, restore its settings backup while your 1.x server is still running. For Codex that means both `~/.codex/config.toml` and `~/.codex/hooks.json`. If you need to wire Codex again, remove the 2.x Librarian MCP entry and its hooks before running `npx @the-librarian/cli@1 install`. For Pi you can also remove the versioned 2.x entry and reinstall `npm:@the-librarian/pi-extension`. Keep the original vault and server until you've confirmed you can find what you need in 2.0.
