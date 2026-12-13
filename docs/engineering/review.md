# Two-Blind-Reviewer Protocol

Every task requires **two independent, blind fresh-context reviews** before opening a PR or marking the task done. Neither reviewer receives the builder's conversation history, commit messages, or design rationale.

## How to run

1. Ensure all local checks pass (`pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm knip`, `pnpm test`, plus `pnpm test:hermes` / `pnpm check:docs` / Playwright smoke as applicable).
2. Generate the two verbatim blind review packets:
   ```sh
   pnpm review:prompts --base <base-branch> --task-file <path-to-task-or-spec-excerpt>
   # or:
   pnpm review:prompts --base <base-branch> --task "<raw task text from plan>"
   ```
   This writes two self-contained prompt files under `.tmp/review/`:
   - `.tmp/review/reviewer-1-functionality.md`
   - `.tmp/review/reviewer-2-quality.md`
3. Spawn **two fresh-context read-only subagents in parallel**, passing each its generated prompt file **verbatim** with zero extra commentary or framing from the builder.
4. **Resolve all `BLOCK` findings:**
   - Fix every blocking issue.
   - Re-run verification checks.
   - Re-run `pnpm review:prompts` and re-invoke the blocking reviewer(s) fresh until both return `VERDICT: PASS`.
5. Record both verdicts (and any blocking findings resolved) in the PR description's `## Blind Review Verdicts` section.

## Reviewer roles

- **Reviewer 1 — Functionality & Scope (`prompts/review-functionality.md`):** Verifies the raw task requirement was faithfully implemented end-to-end and flags extraneous work outside scope. Small supporting changes clearly necessary for the requirement are acceptable; speculative features or unrelated refactors are blocked.
- **Reviewer 2 — Code Quality, Pragmatism, Security & Test Pyramid (`prompts/review-quality.md`):** Reviews maintainability and simplicity, checks for obvious security/privacy issues (extra depth on `sql-guard`, auth, redaction, private mode, DO isolation), verifies functional/behavioural tests cover the change, and enforces the strict test pyramid (flagging unjustified Playwright E2E tests).
