# Release Process (`the-librarian` v2+)

## Normal PRs

- Branch off `main` (or `v2` during pre-release), open a PR, and merge once CI and both blind reviews pass.
- Use clear, user-facing **Conventional Commit** PR titles (`feat(cli): ...`, `fix(core): ...`, `docs: ...`, `refactor: ...`).
- Do **not** manually edit root `package.json` versions or `CHANGELOG.md` on normal PRs.

## During the 2.0 beta

2.x ships as `2.0.0-beta.N` from the `v2` branch, and 1.x users must not notice. Until the full cutover:

- **Releases come from `v2`, not `main`.** `release.yml` runs on pushes to `v2`, and release-please keeps its Release PR there (`chore(v2): release 2.0.0-beta.N`, branch `release-please--branches--v2--components--the-librarian`). `main` keeps 1.x's own release workflow.
- **What a beta touches:**
  - a Git tag and a GitHub Release, marked as a pre-release;
  - npm packages under the `next` tag only.

  Nothing else changes:
  - npm `latest` stays 1.x;
  - GitHub's "latest release", which 1.x installs update to, stays 1.x;
  - there is no Docker image;
  - the Claude marketplace and the docs site follow `main`, so they stay 1.x.

  `@the-librarian/core`, `web` and `server-node` are new packages, so npm also points their `latest` at the first beta. No 1.x install uses them.
- **Enforced in the workflow.**
  - Before release-please runs, the workflow fails if the version in `.release-please-manifest.json` isn't a pre-release (`X.Y.Z-…`) or the config no longer sets `"prerelease": true`. So no stable tag or GitHub release can be created from `v2`. On a Release PR merge, the manifest already holds the new version.
  - After a release is created, the workflow checks that it is a pre-release and that GitHub's latest release is still `v1.*`. If either fails, it stops before npm.
  - npm only ever gets the `next` tag.
- **Version numbers.**
  - `release-please-config.json` uses `"versioning": "prerelease"` with `"prerelease-type": "beta"`, plus `"release-as": "2.0.0-beta.1"` to start the line.
  - **After beta.1 is published, delete `release-as`** in the next PR. Otherwise release-please keeps proposing `2.0.0-beta.1`.
  - From then on, each release counts up: `2.0.0-beta.2`, `2.0.0-beta.3`, …
- **No CI on the Release PR.** release-please pushes with `GITHUB_TOKEN`, which starts no workflows, and the Actions UI doesn't offer a hand-started run because `main`'s `ci.yml` has no `workflow_dispatch`. `v2` has no required status checks (only the repository's Copilot-review and code-quality rulesets apply), so the PR can still be merged.
  - Merge it only when the latest CI run on `v2` is green.
  - The release job repeats the fresh-machine npm smoke against the tag before it publishes.
- **To publish a beta:** merge the Release PR, then check:
  - `npm view @the-librarian/cli dist-tags` shows `latest` still on 1.x and `next` on the beta;
  - `gh release list` shows `Latest` still on a `v1.*` release.
- **Install the beta:** `npx @the-librarian/cli@next install`. The docs, READMEs and connect guides say `@next` during the beta. The CLI and the dashboard choose `@next` for themselves whenever their version is a pre-release, and so does the Pi extension the CLI registers.

### Counting installs without telemetry

2.x has no telemetry. Estimate real installs from npm's public download counts instead, compared over the same period:

```sh
curl -s https://api.npmjs.org/downloads/point/last-week/@the-librarian/cli
curl -s https://api.npmjs.org/downloads/point/last-week/@the-librarian/cordis-plugin
# Per version (last 7 days):
curl -s https://api.npmjs.org/versions/@the-librarian%2Fcli/last-week
```

- Every published version gets a flat ~150–200 downloads from mirrors and security scanners, whether anyone uses it or not. `@the-librarian/cordis-plugin`, which hardly anyone installs, shows that background level.
- Real use is roughly the CLI's count minus that background. Each `npx` run fetches the package only when npm's cache doesn't already have it, so the figure is a rough count of machines, not of runs.
- For the beta, read the per-version counts for `2.0.0-beta.N` against the `next` tag.
- Cloud sign-ups are counted separately, by the Cloud itself.

## Cutting a Release (`release-please`)

*This section describes releases from `main` after the full cutover. During the beta, read it together with the section above.*


- On `main`, `release-please` automatically maintains a single rolling Release PR (`chore(main): release X.Y.Z`) that batches `feat:` and `fix:` commits since the last release, bumps workspace package versions in lockstep, and updates `CHANGELOG.md`.
- Internal `docs:`, `refactor:`, `test:`, and `chore:` PRs do not trigger noisy standalone releases.
- **Run CI on the Release PR by hand.** release-please pushes its branch with `GITHUB_TOKEN`, and GitHub never starts workflows for those pushes, so the PR has no checks and branch protection blocks it. Each time the Release PR is updated, run `gh workflow run ci.yml --ref release-please--branches--main` (or *Actions → CI → Run workflow* on that branch) and wait for it to pass. GitHub only offers a hand-started run when the workflow on the default branch (`main`) allows it, which it does from the 2.0.0 cutover onwards. release-please also needs *Allow GitHub Actions to create and approve pull requests* switched on, for the organisation and for this repo.
- **Required checks on `main`** are the v2 CI job names: *Build, lint, typecheck, knip, test, docs-guard*, *Docs site & Web UI smoke (Playwright)*, *Fresh-machine npm install smoke (ubuntu-latest)*, *Fresh-machine npm install smoke (macos-latest)* and *Oldest supported Node (22.16.0)*. They replaced the 1.x names when v2 was promoted to `main`; rename them in branch protection whenever a CI job is renamed. *ruff + pytest (integrations/hermes)* is left out on purpose: it only runs when Hermes files change, so requiring it would block every other PR.
- **To ship a release:** click **Merge** on the rolling Release PR whenever you want to publish a batch (weekly, per milestone, or immediately for an urgent fix). Merging it automatically creates the `vX.Y.Z` Git tag and GitHub Release, and `.github/workflows/release.yml` then publishes `@the-librarian/{core,web,server-node,cli,cordis-plugin,pi-extension}` to npm (`latest` for stable versions, `next` for pre-releases), packed with `pnpm pack` so `workspace:*` dependencies become real versions, and published with npm trusted publishing and provenance.
- **No Docker image for 2.x.** It runs as a native Node.js service (22.16+), and the CLI refuses `--docker`. The `ghcr.io/code-ministry-ltd/the-librarian` image (`:latest`, `:v1`) stays 1.x.
- **Versions move in lockstep.** release-please bumps every package manifest, the Antigravity plugin manifest, the Hermes plugin (`plugin.yaml`, `__init__.py`) `CLI_VERSION` and the dashboard's `WEB_VERSION` (marked `x-release-please-version`). Never edit them by hand.
- **npm trusted publishing** is configured per package on npmjs.com for this repo and `.github/workflows/release.yml`. A package's first publish can't use it yet: set the `NPM_TOKEN` repository secret for that release, configure the trusted publisher, then delete the secret.
- **Before releasing**, CI's *Fresh-machine npm install smoke* (Linux + macOS) must be green: it packs the packages, installs only the CLI into an empty `HOME`, runs `librarian install` (checking the Claude Code hooks it installs), starts the server and checks `/healthz`, the dashboard and the 4 MCP tools. Run it locally with `pnpm build && pnpm smoke:npm`.
- **Hermes Plugin Catalog:** Only when `integrations/hermes/librarian/` changes in a release, open the follow-up PR to `NousResearch/hermes-agent` updating `sha` and `version` in `plugin-catalog/librarian.yaml`.

*(At the full cutover, `2.0.0` is set the same way the beta line was: put `"release-as": "2.0.0"` in the config, drop `"prerelease"`, `"versioning"` and `"prerelease-type"`, point `release.yml` back at `main`, and remove the beta guards, and drop `@next` from the docs and READMEs. The `Release-As: 2.0.0` footer on an earlier commit no longer applies once beta releases exist. `2.0.0` is then the first release cut from `main` by release-please; its changelog starts at `bootstrap-sha`, where `v2` branched from the frozen 1.x line. 1.x lives on the `v1` branch and the `ghcr.io/code-ministry-ltd/the-librarian:v1` image.)*
