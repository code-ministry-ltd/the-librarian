# Testing & Quality Standards

## Quality tooling

- **TypeScript:** Strict mode (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`). Zero `any`; no `@ts-ignore` / `@ts-nocheck` (`@ts-expect-error` requires a >=10-char explanation).
- **ESLint 10 + Prettier:** `--max-warnings 0`. Architectural rules enforce `packages/core` runtime purity (zero `node:*` or Cloudflare imports).
- **Dead code:** `knip` runs in CI to block unused files, exports, and dependencies.
- **Python (`integrations/hermes`):** `ruff check`, `ruff format --check`, `python3 -m py_compile`, `pytest`. Runtime stays stdlib-only.
- **Security:** `pnpm audit --prod --audit-level=high` in CI. Never commit secret-shaped literals; build redaction fixtures dynamically from short parts.

## Testing philosophy

- **Test behaviour, not implementation.** Every piece of functionality must be verified from a functional perspective (inputs -> observable state/outputs). Do not assert internal call sequences or private helper shapes that break on valid refactors.
- **No numeric coverage percentage gates.** Coverage numbers incentivize shallow getter tests. Instead, the reviewer verifies that all new/changed behaviour has meaningful functional tests at the right layer of the pyramid.
- **Real implementations over mocks.**
  - Never mock SQLite, FTS5, Hono routing, or the MCP protocol layer.
  - Only fake external third-party/network vendors (Workers AI via `fake-ai.mjs`, `send_email`, Paddle webhooks/API).
- **Regression-first for bugs.** Every bug fix starts with a failing functional test reproducing the bug before fixing it.
- **Behavioural test names.** `"private mode strips prose and session_id client-side while shipping anonymous usage"` beats `"test_strip_3"`.
- **Flaky tests are bugs.** Fix root causes; never paper over flakiness with retries.
- **Synthetic data only.** Never commit real user transcripts, emails, or tokens.

## The Test Pyramid (strict)

Push every test as far down the pyramid as it can go without losing realism:

1. **Unit & Security Invariants (Vitest — milliseconds, bulk of suite)**
   - Secret redaction, failure-aware tool breadcrumbs, model token/cost normalisation, sampled-skeleton builder, and adversarial `sql-guard.ts` rejection (writes, `PRAGMA`, `ATTACH`, `RECURSIVE` CTEs, Cartesian joins, >50-byte `LIKE`, unindexed full `turns` scans via `EXPLAIN QUERY PLAN`).
2. **Dual-Runtime Core Contract Suite (Vitest: Node `node:sqlite` + Cloudflare `workerd`)**
   - The exact same core suite runs against real in-memory `node:sqlite` AND real Miniflare/`workerd` Durable Object SQLite (`@cloudflare/vitest-plugin`).
   - Covers migrations, idempotent ingestion, `usage_daily` rollups, all 4 MCP tools (incl. `mode: "resume"`), `rowsRead` budgets, and content-free `mcp_events`.
3. **Integration, Privacy & Harness Parity (Vitest + `pytest`)**
   - Real `server-node` HTTP/MCP server on an ephemeral port (including proving the dedicated `readOnly: true` SQLite connection refuses writes at the SQLite layer).
   - Wire-level privacy tests for all 8 harnesses proving `[librarian:private=on]` transmits zero prose/tool-calls/project/session-id while shipping anonymous `usage[]`.
   - Real harness log fixture parsing + schema drift-guard tests pinning Pi & Hermes (`pytest`) to `@the-librarian/core`'s 4 MCP tools.
   - Deterministic synthetic retrieval regression corpus (20–30 sessions checking `search_sessions` + `read_session(mode: "resume")` without calling any LLM).
   - UI component/logic tests run fast in Vitest outside a browser wherever possible.
4. **End-to-End Browser & CLI Smoke (Playwright — VERY SPARING)**
   - Browser tests are slow, expensive, and brittle. Keep Playwright strictly limited to **a small set of thin primary-flow smoke tests** proving the full stack holds together (app boots, primary views render and wire to the real API, light/dark themes + `axe-core` WCAG 2.1 AA on docs/app).
   - **Never** add a Playwright test for validation branches, edge cases, filtering permutations, or backend logic that can be tested in Layers 1–3.
   - Adding a non-smoke Playwright test is permitted **only** for a critical requirement that genuinely cannot be verified without a real browser, and the PR must explicitly justify why. The reviewer enforces this rule.
   - Clean temp `$HOME` CLI smoke tests cover `install`, `import`, and `update`.
