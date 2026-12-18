# Review protocol

Use one reviewer and one review by default. The hard limit is two reviews total for the same change, including any re-review. Parallel reviewers, fresh contexts, follow-up commits and CI retries all count toward the same limit if they trigger a review.

1. Run the relevant checks from `AGENTS.md` and stage the intended changes.
2. Generate one packet with `pnpm review:prompts --base <base-branch> --task "<requirement>"` or use `--task-file <path>`. Give only the generated `.tmp/review/review.md` to one independent, fresh-context, read-only reviewer.
3. Stop on a pass. If there are blockers, assess them against the requirement and address confirmed problems in one round of fixes. Run targeted checks. When those checks establish the fixes, finish without another review.
4. Only if material uncertainty remains, request one focused re-review. Supply the original blockers, the fixes and the relevant test results. Limit it to those fixes and regressions they introduce.
5. Stop after the second review. If blockers remain, report them to the maintainer and pause the merge. Never start another review cycle for the same change.
6. Record the actual verdicts, fixes and verification in the PR’s `## Blind Review Verdicts` section. Keep unrelated improvements in the backlog.
