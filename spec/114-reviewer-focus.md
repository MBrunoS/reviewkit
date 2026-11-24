# Reviewer focus and manual testing (#114)

ReviewKit has three pillars: help the reviewer decide what to focus on,
perform the consolidated review, and help the reviewer test manually.
Strengthen the first and third without weakening the second.

## Implementation and acceptance

1. Build a deterministic reading guide from the pinned diff, path classes,
   mechanical rename evidence, findings, and unresolved stage observations.
   Every changed path appears once. Findings, risk paths, removals, unexplained
   changes and untested high-risk cases take precedence over skip evidence.
   Unknown coverage means Skim. Proven tests alone do not establish that an
   entire source file is safe. Show changed-line totals and sort the change
   explanation by the same priority. Keep enough inputs in the saved report
   record to reproduce the guide after trimming; leave the public JSON
   expansion to #115.
2. Write structured manual checks during reporting, independently of app
   setup, and render a durable checklist linked by the report. Each check has
   starting state, steps, expected result, and a broken-condition check.
   App preparation is optional: worktree, seeded, or running. Missing setup
   instructions reduce preparation, never remove the checklist.
3. Give the hand-off instructions for offering to save discovered, verified
   setup and preparing a worktree early after the reviewer chooses it.
   Preserve isolation and lifecycle cleanup.

## Structure, style and verification

Pure TypeScript helpers belong in `scripts/review/`, behavior tests in
`tests/unit/review/`, agent instructions in `skills/`, user guidance in `docs/`.
Follow existing two-space, single-quote, no-semicolon code, e.g.
`const group = reasons.length ? 'Read closely' : 'Skim'`.
Use failing behavior tests before implementation, then `pnpm test`,
`pnpm typecheck`, and `pnpm build` (the tracked bundle is required here).
No new dependencies. Do not execute reviewed code in headless mode, infer
credentials, alter the reviewer's checkout, or start an app before selection.

## Field validation

Record five historical-PR comparisons and one real hand-off on each host.
Synthetic tests do not fulfill these criteria. Record unavailable environments
and remaining validation honestly; do not close #114 until they are satisfied.

## Implementation status

- Reading guide, structured checklist, optional worktree preparation, and the
  hand-off instructions for seeded/running levels, learned setup and early
  preparation are implemented. The guide and checklist preserve the review's
  existing finding categories and proof rules.
- Automated checks exercise Lite/Standard/Deep reports without app notes,
  altered guide/checklist rejection, saved reviewer results through rerender
  and trim, pinned worktree installation/reuse/cleanup, and headless refusal.
  Final verification: `pnpm typecheck`, `pnpm build` and `git diff --check`
  pass. `pnpm test`: 905 passed, 4 skipped, and the two baseline failures below.
- Two unrelated suite failures reproduce on an untouched archive of commit
  `e56fc91`: Bun classifies the removed-symbol case as detects-change rather
  than crashed, and an empty directory output is refused before the test's
  expected hashing-error message. Do not weaken those tests in this change.
- Five-PR deeper-review comparison is pending. The available same-repository
  saved reports cover one PR at two heads; the five recent merged PRs' GitHub
  discussion timelines contain no saved reviews. Do not count unit fixtures
  or repeated heads of one PR as five reviewed PRs.
- Real Claude Code/Codex running hand-offs and saved-setup reuse are pending
  selection of an application repository/PR. Both host executables exist;
  their presence is not evidence of a successful hand-off.
