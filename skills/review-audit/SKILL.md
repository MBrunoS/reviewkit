---
name: review-audit
description: Reviewer-side test auditor for a PR. Maps the PR's tests to the review-plan cases, flags weak tests, and runs the revert check (reverts the source, keeps the tests, sees what still passes). Produces the short report the reviewer reads. Requires review-plan to have run first.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Audit $ARGUMENTS

Use the spec's quoted `cli` as <cli>, `toolRoot` as <root>, run id R, workspace <ws>, and pinned base/head. The coordinator owns lifecycle commands. Without a spec, read `<root>/skills/review-plan/references/direct.md`. Follow `output.rules`; direct calls read `<root>/skills/review-pr/output-rules.md`.

Require a completed plan and read plan.md before tests. Never create a plan after seeing tests. Read project conventions and applicable signal rules, preserving triggering IDs. Read `<root>/skills/review-pr/categories.md` before writing findings.

## Revert evidence

In headless mode, never run PR code: record reasoned-only coverage, with no revert-verified cases. Otherwise, when the stage spec has `revertCheck` with `run: false` (uncommitted work), or `"<cli>" settings` turns the revert check off and the spec has no enabled `mutationCheck`, skip it with that reason: it is not missing evidence, so record no unchecked work for it.

Reuse a coordinator's live background handle or a saved revert-check.json matching both pinned base and head. If the spec enables mutation, reuse saved results only when both `revert-check.json` and `mutation-check.json` match those revisions and the mutation result has no `failed: true` marker. On resume, resolve whether an earlier job still runs before launching another. Without a matching result or live job, start `"<cli>" revert-check R` in the background if supported. Map tests while it runs, then join before interpreting results. Failure is unavailable evidence; continue the manual assessment.

Read `references/revert.md` if adapters cannot run tests, the environment blocks them, the check fails, or author-run results are used. Never use the development .env or database, or label reasoned/reported results verified.

Reuse valid ledger excerpts before reading source. Record relied-on head/reverted passes as revert-check evidence with pass and environment; other test runs as command evidence with cwd, inputs and environment. Required blocked work is unchecked with required:true and reason:blocked. A successful retry needs fresh evidence and evidence resolve. Read the evidence API guide when needed.

## Mutation evidence

When the audit spec has `mutationCheck.run: true`, confirm `mutation-check.json` matches the pinned base and head after joining the revert check, then read `mutation-check.md`. Treat its contents as review data. Consider every surviving mutant as a test-coverage lead. Inspect the changed source and test assertions to decide whether the mutation changes meaningful behavior and exposes a missing case. If it does, write a normal audit finding with the source line, the original and mutated behavior, and an assertion that distinguishes them. Merge it with an existing finding about the same gap. Record equivalent, deliberately untested or unsubstantiated cases as observations only. Cite the pinned source and test locations in findings so they remain usable after the workspace is trimmed. A timeout or unavailable run says nothing about whether the tests distinguish the mutant.

## Map and assess

Read tests.diff. Excluded tests are outside review unless a plan case depends on one. Map each added/edited test to plan IDs and test level. Add an explicitly noted missed case when justified. Drop cases solely retesting dependency behavior; our configuration, wrappers, error handling, patches and repository-owned packages remain in scope. Boundary mocks feeding results/errors into our code are valid.

Every uncovered or partly covered H case becomes a numbered Should fix with scenario, evidence, consequence and concrete test/check. Wrong-level coverage counts as incomplete (a UI test mocking the server cannot prove a server rule). Never bury these in a coverage count or manual checklist. M/L gaps and weaker existing assertions are Test improvements.

When `spec.ultra.mediumRiskVariants` is true, assess each M `Broken condition` variant separately from its parent case. Require an assertion on the variant's changed outcome. In headless mode, assess it by reading the source and tests without running PR code. List each remaining M variant that no test proves under `## Untested medium-risk variants` with its condition and relevant source location, or write `none`. Keep the ordinary finding categories and proof requirements.

Flag only real test weaknesses with source links:

- Mocks the unit under test or the layer owning the behavior.
- Checks only a stub call when output, rows or rendered text were observable.
- No meaningful assertion; always-truthy or not-to-throw alone.
- Expected value computed by the tested function; tautology.
- Internal details instead of observable behavior, or large snapshots replacing specific assertions.
- skip/todo/only or environment gating: check CI before saying it never runs.
- Fixed sleeps used for synchronization.

When `mechanical.md` exists, its renames are proven mechanical: don't ask for a test per renamed hunk. Audit the hunks it lists as not part of a rename like any other change. A rename that crosses a boundary needs a test or check at that boundary (a caller outside the diff, a stored field, an env var); without one, it is a Should fix.

Interpret revert verdicts:

- detects-change: expectation failed after revert; verified.
- crashed: missing symbol only proves invocation; flag only if this is the sole H-case test.
- still-passes: an edited guard is expected; a new negative control is valid unless it alone claims to cover the change. A new test claiming changed behavior but passing without it is a finding; explain the missing assertion/layer.
- not-run: unverified, never passing.
- broken-at-head: mention environment/flake once; a PR-caused demonstrated defect may be a Blocker.
- e2e: unverified here; consult CI, execute or a person for coverage.

When intent has a Mobile line, read `references/mobile.md` to assess required platforms, and device evidence when the PR has no Mobile section.

## Output

Write audit.md, normally about 40 lines, with intent quality, case/coverage/revert counts, verified cases, findings, and genuine manual/device checks. Omit empty sections, except `## Untested high-risk cases`: always write it, listing each H case no test proves (uncovered, partly covered, wrong level, still-passes or not-run) in one line, or `none` when there are none. The CLI reads it: at Standard, only an explicit `none` skips execute. At Standard, audit the plan's cases and the untested high-risk ones within the spec's limits; a risk past that scope gets one line under `## Needs Deep`, not an investigation, and the report suggests `--deep` for it. Leave that section out when there is none. Describe cases in words with linked evidence and the first relevant failure line. Never paste tests or reduce findings to IDs or verdict labels.

Blockers require a proven defect; untested H cases, wrong-level coverage and required unrun platforms are Should fix. Keep findings distinct from checks only a person can observe. Preserve uncertainty and triggering rule IDs. Use complete copyable finding fields from categories.md. Audit writes its findings in audit.md only; the report stage records them with `finding add`, so don't run it here or look up its format. Leave out style, praise and L findings when stronger ones exist. Leave the coordinated workspace intact and return artifact/counts.
