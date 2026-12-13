# Release Process (`the-librarian` v2+)

## Normal PRs

- Branch off `main` (or `v2` during pre-release), open a PR, and merge once CI and both blind reviews pass.
- Use clear, user-facing **Conventional Commit** PR titles (`feat(cli): ...`, `fix(core): ...`, `docs: ...`, `refactor: ...`).
- Do **not** manually edit root `package.json` versions or `CHANGELOG.md` on normal PRs.

## Cutting a Release (`release-please`)

- On `main`, `release-please` automatically maintains a single rolling Release PR (`chore(main): release X.Y.Z`) that batches `feat:` and `fix:` commits since the last release, bumps workspace package versions in lockstep, and updates `CHANGELOG.md`.
- Internal `docs:`, `refactor:`, `test:`, and `chore:` PRs do not trigger noisy standalone releases.
- **To ship a release:** click **Merge** on the rolling Release PR whenever you want to publish a batch (weekly, per milestone, or immediately for an urgent fix). Merging it automatically creates the `vX.Y.Z` Git tag and GitHub Release, which triggers npm publishing (`@the-librarian/{cli,core,web}`) and GHCR Docker image builds.
- **Hermes Plugin Catalog:** Only when `integrations/hermes/librarian/` changes in a release, open the follow-up PR to `NousResearch/hermes-agent` updating `sha` and `version` in `plugin-catalog/librarian.yaml`.

*(During Phases 1–3 on the `v2` branch prior to public `2.0.0`, pre-releases such as `2.0.0-alpha.1` are cut explicitly at phase exit gates under the npm `next` dist-tag.)*
