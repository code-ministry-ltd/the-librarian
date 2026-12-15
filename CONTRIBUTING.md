# Contributing to The Librarian

Thanks for picking this up. Read [AGENTS.md](./AGENTS.md) first: its house rules apply to every change, whether a person or an agent writes it.

## Prerequisites

- **Node.js 24 LTS** (`node:sqlite` is built in; there are no native addons).
- **pnpm 9.15.x** via Corepack: `corepack enable && corepack prepare pnpm@9.15.0 --activate`.
- For the Hermes integration: Python 3.11+ and [`uv`](https://docs.astral.sh/uv/) (or `ruff` and `pytest` on your PATH).
- Docker only if you work on the container image.

## Clone, install, verify

```sh
git clone git@github.com:code-ministry-ltd/the-librarian.git
cd the-librarian
pnpm install      # also installs the lefthook pre-commit hooks
pnpm build
pnpm test         # Vitest on Node 24 and workerd
```

## Run it locally

```sh
pnpm build
LIBRARIAN_DATA_DIR=./.data node packages/server-node/dist/bin.js   # server + built dashboard on :8787
pnpm --filter @the-librarian/web dev                               # optional: dashboard with hot reload, proxied to :8787
```

To point your own harnesses at a dev server, run `node packages/cli/dist/bin.js install --no-service --port <port>`.

## Workspace layout

| Path | What lives there |
|---|---|
| `packages/core` | Runtime-pure core: SQL schema and migrations, ingestion and redaction, the four MCP tools, the SQL guard, analytics, titler, primer, Hono HTTP + MCP app. **No `node:*`, `cloudflare:*` or `wrangler` imports** (ESLint enforces it). Every test runs on Node 24 `node:sqlite` and on `workerd`. |
| `packages/server-node` | The self-hosted server: `node:sqlite` adapter, `config.json` auth and pairing codes, retention and titling scheduler, exports, static dashboard. |
| `packages/web` | The Reading Room dashboard (Vite + React + TanStack Query), also used by the Cloud. Design rules: [DESIGN.md](./DESIGN.md) and [PRODUCT.md](./PRODUCT.md). |
| `packages/cli` | `@the-librarian/cli`: install, update, server, import, import-v1, status, doctor. |
| `integrations/<harness>` | One integration per harness. `integrations/_shared/capture-helpers.mjs` is copied byte-identical into each JavaScript integration; Hermes has a Python port. |
| `apps/docs` | The Starlight documentation site, including the archived `/v1/` docs. |
| `scripts/` | Docs generation and drift check, screenshots, review packets, the npm install smoke. |
| `docs/` | [Architecture](./docs/architecture/), [engineering standards](./docs/engineering/), [slash-command contract](./docs/slash-commands.md), [ADRs](./docs/adr/). |

## Where to add what

- **A change to an MCP tool** (`list_sessions`, `search_sessions`, `read_session`, `query_sessions`): `packages/core/src/mcp-server.ts` and `retrieval.ts`. These four are a cross-harness contract: Hermes and Pi mirror the schemas and have parity tests, and `pnpm docs:gen` regenerates the reference. Never add a write tool (house rule 6).
- **An HTTP route**: `packages/core/src/http-app.ts`, so it works self-hosted and in the Cloud. Node-only behaviour goes through `extendApp` in `packages/server-node/src/server.ts`.
- **A schema change**: a new migration in `packages/core/src/db/migrations/`, registered in `db/migrate.ts`, tested on both runtimes.
- **A dashboard view**: `packages/web/src/`, following DESIGN.md tokens; cover behaviour with DOM tests, not Playwright.
- **A CLI command**: `packages/cli/src/commands/`, with usage text in `src/usage.ts` (the CLI reference is generated from it).
- **A capture change**: `integrations/_shared/capture-helpers.mjs`, then copy it into every integration and mirror it in Hermes. Capture must fail soft (house rule 4).

## Checks

```sh
pnpm lint            # eslint --max-warnings 0 + prettier --check
pnpm typecheck
pnpm knip            # unused files, exports, dependencies
pnpm test
pnpm test:hermes     # ruff + pytest for integrations/hermes
pnpm docs:gen        # after pnpm build, when tools, the primer or CLI usage change
pnpm check:docs
pnpm smoke:npm       # pack, install the CLI into an empty HOME, start the server, probe it
```

Tests follow [docs/engineering/testing.md](./docs/engineering/testing.md): behaviour against real SQLite and real `workerd`, and very few browser tests.

## Pull requests

- Branch from `v2` (or `main` once 2.0 has shipped); never push to `main`.
- Conventional Commit titles (`feat(core): …`, `fix(cli): …`). Don't bump versions or edit `CHANGELOG.md`: release-please does that ([releases.md](./docs/engineering/releases.md)).
- Run the two blind reviews from [docs/engineering/review.md](./docs/engineering/review.md) and record both verdicts in the PR body.
- User-facing changes update the docs in the same PR.
- Never commit transcripts, secrets or secret-shaped literals; build test secrets at runtime from short parts.
