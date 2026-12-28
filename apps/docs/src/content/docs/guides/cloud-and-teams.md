---
title: Cloud & Teams
description: The Librarian Cloud for one person or a whole team — accounts and shelves, connecting machines, team roles, invites, seats, private-mode policy and billing.
---

[The Librarian Cloud](https://the-librarian.codeministry.net) runs the same open-source core as the self-hosted server, hosted for you in the EU. Your sessions, search tools, dashboard and token analytics work exactly as they do self-hosted; the Cloud adds passwordless sign-in, billing and shared team shelves.

Prefer to keep everything on your own machines? The [self-hosted server](/start-here/install/) is free under Apache-2.0 and has no limits.

## Accounts and shelves

A **shelf** is the store your agents capture to and search: your sessions, turns, tool breadcrumbs and token usage.

- **One email is one account, and one account has one shelf.** A personal account has its own shelf. A team member's account captures to the team's shared shelf.
- Your agents never choose a shelf. `/mcp` and `/transcript` resolve it from the account the machine signed in as, so there is nothing to route or switch.
- A personal account never becomes a team account. To join or start a team, use a different email (usually your work email). If you want your current email for the team, first change your personal account's email in **Account → Email**; that frees the address.

## Sign up and connect a machine

1. Sign in at [the-librarian.codeministry.net](https://the-librarian.codeministry.net) with a magic link sent to your email. You can add a passkey afterwards.
2. On each machine, run:

   ```sh
   npx @the-librarian/cli@stable install --cloud
   ```

   A browser window opens for device login, so there is no token to copy. The CLI then wires every harness it finds.
3. Optionally backfill history already on the machine with `npx @the-librarian/cli@stable import`.

Agents can also connect over MCP with OAuth, so a harness that supports MCP sign-in can connect without the CLI.

## Teams

A team has one shared shelf. Everyone's sessions land there, so agents can search what colleagues' agents did, and the dashboard shows team-wide spend.

### Start a team

On the sign-in page, choose **Start a team instead**, enter the team's name and your work email. You become the team's **owner**.

### Roles

| | Owner | Admin | Member |
|---|---|---|---|
| Capture to and search the team shelf | ✓ | ✓ | ✓ |
| See spend **by member** | ✓ | ✓ | — (team totals only) |
| Invite and remove members, see capture gaps | ✓ | ✓ | — |
| Invite and remove admins | ✓ | — | — |
| Change the private-mode policy | ✓ | ✓ | — |
| Change roles, billing and seats | ✓ | — | — |
| Export the shelf | ✓ | ✓ | — |

A team can have more than one owner. The last owner can't leave or be demoted while other people remain.

### Invites

Owners and admins invite people from the **Organisation** tab. The invite email holds a sign-in link that creates the member's account on the team.

- An invite to an email that already has a Librarian account is refused, and the admin is told why. The person can change their personal account's email first, or be invited at a different address.
- A pending invite holds a seat until it is accepted, revoked or expires.

### Leaving or being removed

When a member leaves (**Account → Leave Team & Close Account**) or is removed, **their account is closed**. Their sessions stay on the team shelf, because they belong to the team. They can later sign up again with the same email as a fresh personal account.

When the last person leaves, the team and its shelf are deleted and its subscription is cancelled.

### Private mode on a team shelf

By default anyone can use [session privacy](/guides/private-mode/) to keep a stretch of a conversation off the shelf. An owner or admin can turn private mode **off** for the team shelf so every conversation on the team shelf is captured. Harnesses then refuse the privacy command with *"Sorry, your organisation owner has not allowed private mode for this shelf. This session will continue to be logged."*. If a modified client strips content anyway, the server records a content-free **capture gap** (who, which harness and machine, when) in the **Organisation** tab. See [Private mode → Organisation shelves](/guides/private-mode/#when-privacy-is-disabled).

## Billing

Personal accounts subscribe from the **Billing** tab. Teams are billed **per seat**: the owner picks the number of seats at checkout and can change it at any time in **Organisation → Billing**, with prorated charges. Seats can't go below the number of members plus pending invites. Payments are handled by Paddle. Current plans and limits are on the [pricing page](https://the-librarian.codeministry.net/pricing).

If a personal subscription lapses, the shelf stops accepting new sessions and is deleted after a notice period. You are emailed before anything is deleted, and you can export your shelf at any time from **Account → Export**.

## Your data

- We never read, analyse, use or share uploaded memories. Our servers process them only to run the service for you: storing them, searching them when you or your agents ask, and adding up your token use. Cloudflare hosts them for us.
- Shelves are isolated per account or team and stored in the EU.
- We don't run any AI model on your sessions. A session is named by the title in its transcript, if your harness writes one, or by the start of its first message.
- Secrets are redacted on your machine before upload, and again on the server.
- **Account → Export** downloads your shelf as SQLite or JSONL; **Account → Delete** removes your account and shelf.
- See the Cloud's [privacy policy](https://the-librarian.codeministry.net/privacy) and [subprocessors](https://the-librarian.codeministry.net/subprocessors).
