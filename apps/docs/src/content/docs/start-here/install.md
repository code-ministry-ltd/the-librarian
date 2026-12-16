---
title: Install & Connect
description: Set up a Librarian 2.0 server, connect your other machines to it, and keep them up to date.
banner:
  content: The Librarian 2.0 is in beta. It may change a lot, or be dropped. Install it with <code>npx @the-librarian/cli@next install</code>; 1.x is unaffected.
---

> **2.0 is a beta.** It installs from npm's `next` tag (`@the-librarian/cli@next`). Plain `@the-librarian/cli` is still 1.x. It can run on the same machine as 1.x. Coming from 1.x? Read [1.x and the 2.0 beta](/start-here/upgrading-from-v1/) first.

The Librarian has two parts:

- **The server** keeps your sessions and serves the dashboard. Run it on one always-on machine, such as a home server.
- **Clients** are the machines where you use your agents (Claude Code, Codex, Pi and so on). Each one sends its sessions to the server and searches them.

The server machine can be a client too. Or skip the server and use [The Librarian Cloud](#use-the-librarian-cloud-instead).

## Requirements

- **Node.js 22.16 or newer** (any current LTS: 22, 24 or 26). The server uses Node's built-in SQLite, so there's no database or Docker to run.
- **Linux or macOS.** Windows isn't supported yet.
- **Tailscale** (recommended) if you'll connect from other machines. It keeps your server off the open internet and encrypts the traffic. Your sessions are personal data.

## 1. Set up the server

On the machine that will hold your sessions:

```sh
npx @the-librarian/cli@next install
```

The installer asks who will connect:

1. **From my other machines over Tailscale** (recommended, offered when Tailscale is running). The server listens only on this machine's Tailscale address, so only your tailnet can reach it. That includes this machine: open the dashboard at its Tailscale address, not `127.0.0.1`. If Tailscale isn't up yet when the machine starts, the service keeps retrying until it is.
2. **Only from this machine.**
3. **From other machines on my local network.** The server listens on every network interface. Traffic isn't encrypted and anyone on the network can try to connect, so the installer asks you to confirm.
4. **I'll enter the address to listen on.** For another VPN, such as WireGuard, or a specific network interface.

It then starts the server as a background service (a `systemd --user` unit on Linux, `launchd` on macOS), connects the agents it finds on this machine, and prints a summary:

```text
Your Librarian server:
  Dashboard:       http://marvin.tail123.ts.net:8787
  MCP server URL:  http://marvin.tail123.ts.net:8787/mcp

  Admin token:     lib_…
  Save it in your password manager: you sign in to the dashboard with it.
  See it again on this machine with: npx @the-librarian/cli@next admin-token

Connect another machine (this code works once, for 10 minutes):
  npx @the-librarian/cli@next install --remote http://marvin.tail123.ts.net:8787 --pair-code ABCD-1234
```

- **Dashboard** is where you browse sessions and token usage. Sign in with the admin token.
- **MCP server URL** is the address agents connect to. The installer sets it up for you; you only need it to connect a harness by hand.
- **Admin token** gives full control of the server. It's only shown in an interactive terminal. Run `npx @the-librarian/cli@next admin-token` on the server whenever you need it again.

Running `install` again asks the same question, and pressing Enter keeps the current address. In scripts, answer the question with a flag: `--access tailscale`, `--access local`, `--access network`, or `--host <address>` for any other address. With none of these and no terminal, the installer keeps the previous choice, or this machine only on a first install.

## 2. Connect your other machines

On each machine where you use agents, run the command the installer printed:

```sh
npx @the-librarian/cli@next install --remote http://marvin.tail123.ts.net:8787 --pair-code ABCD-1234
```

A pairing code works once and expires after 10 minutes. Make more in the dashboard under **Settings & Connect**. The installer only shows a code in an interactive terminal; in scripts, make one in the dashboard.

Pairing gives the machine its own **device token**, saved in its [settings file](/reference/settings/). A device token can send sessions and search them, but it can't change the server's settings. Revoke a machine in **Settings & Connect** without affecting the others. The server machine's own agents use a device token too, never the admin token. (Earlier betas used the admin token there; `install` or `update` switches it.)

The installer connects every supported agent it finds on the machine. Limit it with `--harnesses claude,pi`. Each harness's page under **Connect** has the details.

## Use The Librarian Cloud instead

```sh
npx @the-librarian/cli@next install --cloud
```

The installer opens a sign-in page and shows a confirmation code. Approve the machine in your browser and it's connected, with no token to copy. Do the same on each machine. See [Cloud & Teams](/guides/cloud-and-teams/) for accounts, team shelves and billing.

## Update

2.0 doesn't update itself. To update, run this on each machine:

```sh
npx @the-librarian/cli@next update
```

`npx` fetches the latest beta. On the server machine, `update` restarts the server on the new version. On every machine, it refreshes each connected agent's setup. Your settings, tokens and sessions stay as they are.

## Backfill existing sessions

```sh
npx @the-librarian/cli@next import
```

Imports past sessions, failed-tool notes, compaction markers and token usage from every supported harness on the machine. Secrets are redacted, and `.librarianignore` and private spans are honoured.

## Reference

- [Settings file](/reference/settings/): what the installer writes, and where.
- [CLI reference](/reference/cli/): every command and flag.
- [1.x and the 2.0 beta](/start-here/upgrading-from-v1/): running both versions on one machine.
