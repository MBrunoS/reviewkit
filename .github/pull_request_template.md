Closes #
Written with: <!-- Claude Code / Codex / Cursor / by hand. Lets a reviewer on another model family pick it up. -->

- [ ] **Trivial change**: copy, styling, a typo, a docs-only edit, or a dependency bump with no code change. If ticked, write one line below and delete every section after it. Reviewers' tooling checks this claim against the diff.

<!--
You own every word here, even when an agent wrote it. Read it before you submit.
The diff already shows what changed, so this asks only for what it can't show.
No test plan section on purpose: the reviewer's agent derives one independently.
-->

## Intent
<!-- The problem in 2–4 sentences, as a user or the system experiences it. Then the acceptance criteria this PR claims to meet, copied or restated from the issue. -->

**Acceptance criteria**
- 

<!-- Optional: to have the review flag changes outside this PR's scope, add a section like this (outside the comment):

## Expected paths
- `src/billing/**`
- `tests/billing/`
-->

## Decisions & deviations
<!-- Why this approach. Alternatives you rejected and why. Anything that departs from the issue, and who agreed to it. Non-obvious code a reviewer would otherwise ask "why is this here?" about. -->
- 

## Blast radius
<!-- Delete the lines that don't apply. Each line you keep is a claim the review checks against the diff. -->
- **Callers affected:** <!-- e.g. every caller of createInvoice() -->
- **Schema:** <!-- changed tables or columns; whether a backfill or deploy ordering is needed -->
- **Config / env / feature flags:** 
- **Outbound messaging:** <!-- a new email, SMS, push or webhook path? behind a flag? -->

## Uncertainty
<!-- Where you (or your agent) guessed, assumed, or weren't sure. "None" is a claim; make it on purpose. -->
- 

## Evidence
<!-- What was actually run, with output, not "tests pass". Commands and trimmed output, a sample request and response, screenshots for UI. Say what was NOT run. -->
