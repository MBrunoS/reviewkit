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

In headless mode, never run PR code yourself. When the spec's `revertCheck.result` is set, ReviewKit is responsible for the check: read that file. It holds the result, or why there is none (not allowed in this repository, CI, a time-out or a failure); none is unavailable evidence, not missing evidence, so record no unchecked work for it, and with none record reasoned-only coverage. Otherwise, when the spec's `revertCheck.run` is false, skip the check with its `reason`: it is not missing evidence, so record no unchecked work for it; in headless mode coverage is then reasoned-only, with no revert-verified cases.

Otherwise run the spec's `revertCheck.command`, in the background if supported, and map tests while it runs. It joins the coordinator's running check, reuses a saved result for the pinned base and head, or runs the check, so never decide that yourself. Wait for it to finish before reading `revert-check.md`. A failure is unavailable evidence; continue the manual assessment. So is a check whose `revert-check.md` says it produced no results, or lists files that did not run at head: those tests have no revert evidence, never read as still-passes.

Read `references/revert.md` if adapters cannot run tests, the environment blocks them, the check fails, or author-run results are used. Never use the development .env or database, or label reasoned/reported results verified.

Reuse valid ledger excerpts before reading source. Record relied-on head/reverted passes as revert-check evidence with pass and environment; other test runs as command evidence with cwd, inputs and environment. Required blocked work is unchecked with required:true and reason:blocked. A successful retry needs fresh evidence and evidence resolve. Read the evidence API guide when needed.

## Map and assess

Read tests.diff. Excluded tests are outside review unless a plan case depends on one. Map each added/edited test to plan IDs and test level. Add an explicitly noted missed case when justified. Drop cases solely retesting dependency behavior; our configuration, wrappers, error handling, patches and repository-owned packages remain in scope. Boundary mocks feeding results/errors into our code are valid.

Every uncovered H case becomes a numbered Should fix with scenario, evidence, consequence and concrete test/check. Wrong-level coverage counts as uncovered (a UI test mocking the server cannot prove a server rule), and so does a test that still passes with the change reverted. An H case a test proves at the right level but only partly (a situation, input or path of it left out) is a Test improvement: name what's left out and the test to add. Never bury these in a coverage count or manual checklist. M/L gaps and weaker existing assertions are Test improvements.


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
- still-passes: never judge it by the new/edited label alone; read the assertion. An edited guard of behaviour the change keeps is fine, but one whose assertion can't fail (inside a branch that doesn't run, or never reached) guards nothing. A new negative control, or a new test of behaviour the change leaves alone, is valid unless it alone claims to cover the change. A new test claiming changed behavior but passing without it is a finding; explain the missing assertion/layer.
- not-run: unverified, never passing.
- broken-at-head: mention environment/flake once; a PR-caused demonstrated defect may be a Blocker.
- e2e: unverified here; consult CI, execute or a person for coverage.

When intent has a Mobile line, read `references/mobile.md` to assess required platforms, and device evidence when the PR has no Mobile section.

## Output

Write audit.md, normally about 40 lines, with intent quality, case/coverage/revert counts, verified cases, findings, and genuine manual/device checks. Include one line `Mapped: <n> of <m> plan cases have a test`, where `<m>` is the plan cases you assessed and `<n>` those at least one test covers at the right level, revert-verified or not (in headless mode, by reading); the CLI counts it for stage yield. Omit empty sections, except `## Untested high-risk cases`: always write it, listing each H case no test proves (uncovered, partly covered, wrong level, still-passes or not-run) in one line, or `none` when there are none. The CLI reads it: at Standard, only an explicit `none` skips execute. At Standard, audit the plan's cases and the untested high-risk ones within the spec's limits; a risk past that scope gets one line under `## Needs Deep`, not an investigation, and the report suggests `--deep` for it. Leave that section out when there is none. Describe cases in words with linked evidence and the first relevant failure line. Never paste tests or reduce findings to IDs or verdict labels.

Blockers require a proven defect; untested H cases, wrong-level coverage and required unrun platforms are Should fix; partly covered H cases are Test improvements. Keep findings distinct from checks only a person can observe. Preserve uncertainty and triggering rule IDs. Use complete copyable finding fields from categories.md. Audit writes its findings in audit.md only; the report stage records them with `finding add`, so don't run it here or look up its format. Leave out style, praise and L findings when stronger ones exist. Leave the coordinated workspace intact and return artifact/counts.
