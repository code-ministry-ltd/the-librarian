# AGENTS.md

You are working on [The Librarian](https://github.com/code-ministry-ltd/the-librarian) v2.0 — an open-source, lossless transcript memory and token-analytics layer for AI agents (Node.js (22.16+) + pure Web-Standard core shared with Cloudflare Cloud). Read this before your first commit and follow it on every change.

## Mandatory references (read before acting)

- **Before writing or modifying tests:** read [docs/engineering/testing.md](./docs/engineering/testing.md).
- **Before opening any PR or marking a task done:** follow [docs/engineering/review.md](./docs/engineering/review.md) verbatim (two blind fresh-context reviews via `pnpm review:prompts`).
- **For releases & PR hygiene:** see [docs/engineering/releases.md](./docs/engineering/releases.md).
- **Architecture decisions & system map:** [docs/adr/](./docs/adr/) and [docs/architecture/](./docs/architecture/).

## Non-negotiable house rules

1. **Be honest about what you ran.** Never claim tests, lint, typecheck, or builds pass without running them. Label anything skipped or unverified.
2. **Privacy beats convenience.** Private mode (`[librarian:private=on]`) strips all prose, tool calls, project names, and real `session_id`s **client-side** before upload (anonymous token counts stay on unless an org admin disables private mode). Bearer tokens go in headers only, never URLs, logs, or errors. Never commit real transcripts or secrets.
3. **GitGuardian fixture rule.** Never commit secret-shaped literals anywhere in source or tests (even redaction tests). Assemble them at runtime from short sub-threshold parts.
4. **Fail-soft in harnesses.** A Librarian / network / parse error must never throw out of a harness hook, block a turn, or leak a stack trace into model context.
5. **Keep `packages/core` runtime-pure.** Zero `node:*`, `cloudflare:*`, `@cloudflare/*`, or `wrangler` imports in `packages/core` (enforced by ESLint). Every core test runs on both Node `node:sqlite` and Cloudflare `workerd`.
6. **Sacred cross-harness contracts.** The 4 read-only MCP tools (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`), the primer (`packages/core/src/primer.ts`), and the `/toggle-private` + `/continue` slash commands stay in lockstep across all 8 `integrations/`. Never add agent write tools or unsolicited session-start journal injection.
7. **Functional tests & strict test pyramid.** Test behaviour against real SQLite / real `workerd` — not internal implementation details or mocks. Be **very sparing with Playwright browser E2E tests** (thin primary smoke flows only; see `docs/engineering/testing.md`).
8. **Two blind reviews before every PR.** Never open a PR or mark a task done without running `pnpm review:prompts` and completing both fresh-context blind reviews (`docs/engineering/review.md`). Record both verdicts in the PR body.
9. **Docs are part of the change.** Any user-facing change updates `apps/docs`, `README.md`, or `docs/architecture/` in the same PR. Always run `pnpm build` before `pnpm docs:gen` / `pnpm check:docs`.
10. **Branch & PR only — never push to `main`.** Use Conventional Commits (`feat(core): ...`, `fix(cli): ...`). Do **not** manually bump `package.json` or edit `CHANGELOG.md` on normal PRs — `release-please` batches releases automatically. Include a `Co-Authored-By:` trailer when an AI agent meaningfully contributed.
11. **Keep the maintainer's TODO current.** Update `~/Documents/obsidian-md/Projects/The Librarian/2.0/TODO.md` when work starts, finishes, or changes scope (skip if the file is absent on this machine).

## Verification commands

```sh
pnpm build             # build every workspace (run before docs:gen / check:docs)
pnpm lint              # eslint --max-warnings 0 + prettier --check
pnpm typecheck         # tsc --noEmit across workspaces
pnpm knip              # unused files, exports & dependencies
pnpm test              # Vitest across Node 24 + workerd (CI also runs the node:sqlite suites on Node 22.16)
pnpm test:hermes       # ruff check/format + py_compile + pytest (integrations/hermes)
pnpm check:docs        # verify generated MCP/CLI/primer docs are in sync
pnpm smoke:npm         # pack, install the CLI into an empty HOME, start the server, probe it (after build)
pnpm review:prompts    # assemble verbatim blind-reviewer packets
```

`lefthook` runs `prettier --check`, `eslint --max-warnings 0`, and `ruff` on staged files at commit time. Never pass `--no-verify`.

When an instruction file and the existing code disagree, follow the conventions in the code and point out each mismatch in your final reply.
