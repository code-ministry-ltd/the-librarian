# Releases

## Changes and release PRs

Open normal PRs against the production branch. Keep version files and the changelog under release-please. Use Conventional Commit titles and complete the review and CI before merging. Release-please maintains a rolling Release PR on `main` and creates a tagged GitHub draft when the Release PR merges. It leaves the registry untouched. Keep `force-tag-creation` on: GitHub gives an untagged draft no tag until it's published, and release-please then can't find the latest release and opens a bogus 2.0.0 Release PR.

GitHub skips workflows for Release PRs created by its Actions token. Run CI on the Release PR branch with `gh workflow run ci.yml --ref <release-pr-branch>` and confirm the PR's latest SHA passed. This includes the oldest supported Node version, the Linux and macOS packaged-install smokes, the Node and workerd tests, and the docs and web smoke. Keep the required check names in branch protection in sync with CI. If GitHub still reports the checks as missing after the manual run passes, push an empty commit to the Release PR branch and wait for its push checks.

## Stable 2.x

The public command is `npx @the-librarian/cli@stable install`. The CLI and Pi extension keep npm `latest` on 1.x. Existing beta versions remain available on `next`. The old Claude marketplace entry is pinned to the `v1` branch. GitHub Latest and the Docker image's `:latest` and `:v1` tags remain on 1.x. The stable 2.x release runs as a native Node service.

After CI and the migration rehearsal pass, obtain the maintainer's go-ahead before running **Release** manually on `main` with the draft's tag. The workflow checks the draft's commit and package version, repeats the packed install smoke, publishes workspace packages to npm `stable` through trusted publishing, and publishes the GitHub draft without marking it Latest. The workflow publishes the CLI after its dependencies and extensions. Each package has an npm trusted publisher for this repository and `release.yml` with publish permission only, and the workflow holds no npm token. A new workspace package needs a manual first publish before its trusted publisher can be added.

After publication, verify a clean `npx @the-librarian/cli@stable --version`, an ordinary 1.x update, the production docs and `/v1/`, and GitHub's Latest release. Publish the 1.x dashboard notice through the 1.x patch only when the migration guide and stable install are available.

## Release package and adoption checks

Build before `pnpm docs:gen` or `pnpm check:docs`. Run `pnpm build && pnpm smoke:npm` locally to exercise the packed installation against an empty home and check the server, dashboard and MCP.

Use the same period for npm's CLI download counts by version, the related packages, and the GitHub traffic snapshots. Automated traffic and repeated downloads are included in these sources. Keep GitHub clones and asset downloads separate from npm. Neither measures active installations directly. No client telemetry is involved.
