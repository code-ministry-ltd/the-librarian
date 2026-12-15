# Release Process (`the-librarian` v2+)

## Normal PRs

- Branch off `main` (or `v2` during pre-release), open a PR, and merge once CI and both blind reviews pass.
- Use clear, user-facing **Conventional Commit** PR titles (`feat(cli): ...`, `fix(core): ...`, `docs: ...`, `refactor: ...`).
- Do **not** manually edit root `package.json` versions or `CHANGELOG.md` on normal PRs.

## Cutting a Release (`release-please`)

- On `main`, `release-please` automatically maintains a single rolling Release PR (`chore(main): release X.Y.Z`) that batches `feat:` and `fix:` commits since the last release, bumps workspace package versions in lockstep, and updates `CHANGELOG.md`.
- Internal `docs:`, `refactor:`, `test:`, and `chore:` PRs do not trigger noisy standalone releases.
- **Run CI on the Release PR by hand.** release-please pushes its branch with `GITHUB_TOKEN`, and GitHub never starts workflows for those pushes, so the PR has no checks and branch protection blocks it. Each time the Release PR is updated, run `gh workflow run ci.yml --ref release-please--branches--main` (or *Actions → CI → Run workflow* on that branch) and wait for it to pass. GitHub only offers a hand-started run when the workflow on the default branch (`main`) allows it, which it does from the 2.0.0 cutover onwards. release-please also needs *Allow GitHub Actions to create and approve pull requests* switched on, for the organisation and for this repo.
- **Required checks on `main`** are the v2 CI job names: *Build, lint, typecheck, knip, test, docs-guard*, *Docs site & Web UI smoke (Playwright)*, *Fresh-machine npm install smoke (ubuntu-latest)* and *Fresh-machine npm install smoke (macos-latest)*. They replaced the 1.x names when v2 was promoted to `main`; rename them in branch protection whenever a CI job is renamed. *ruff + pytest (integrations/hermes)* is left out on purpose: it only runs when Hermes files change, so requiring it would block every other PR.
- **To ship a release:** click **Merge** on the rolling Release PR whenever you want to publish a batch (weekly, per milestone, or immediately for an urgent fix). Merging it automatically creates the `vX.Y.Z` Git tag and GitHub Release, which triggers `.github/workflows/release.yml` to:
  - publish `@the-librarian/{core,web,server-node,cli,cordis-plugin,pi-extension}` to npm (`latest` for stable versions, `next` for pre-releases), packed with `pnpm pack` so `workspace:*` dependencies become real versions, and published with npm trusted publishing and provenance;
  - build, smoke-test (healthz + dashboard) and push `ghcr.io/code-ministry-ltd/the-librarian:vX.Y.Z`, plus `:v2` and `:latest` for stable versions or `:next` for pre-releases.
- **Versions move in lockstep.** release-please bumps every package manifest, the Antigravity plugin manifest, the Hermes plugin (`plugin.yaml`, `__init__.py`) and `CLI_VERSION` (marked `x-release-please-version`). Never edit them by hand.
- **npm trusted publishing** is configured per package on npmjs.com for this repo and `.github/workflows/release.yml`. A package's first publish can't use it yet: set the `NPM_TOKEN` repository secret for that release, configure the trusted publisher, then delete the secret.
- **Before releasing**, CI's *Fresh-machine npm install smoke* (Linux + macOS) must be green: it packs the packages, installs only the CLI into an empty `HOME`, runs `librarian install` (checking the Claude Code hooks it installs), starts the server and checks `/healthz`, the dashboard and the 4 MCP tools. Run it locally with `pnpm build && pnpm smoke:npm`.
- **Hermes Plugin Catalog:** Only when `integrations/hermes/librarian/` changes in a release, open the follow-up PR to `NousResearch/hermes-agent` updating `sha` and `version` in `plugin-catalog/librarian.yaml`.

*(`2.0.0` is forced by the `Release-As: 2.0.0` footer on the commit that made v2 releasable; without it release-please would continue the `2.0.0-alpha` pre-release line. Keep rebase merges for `v2` → `main` so the footer survives. `2.0.0` is the first release cut from `main` by release-please; its changelog starts at `bootstrap-sha`, where `v2` branched from the frozen 1.x line. 1.x lives on the `v1` branch and the `ghcr.io/code-ministry-ltd/the-librarian:v1` image.)*
