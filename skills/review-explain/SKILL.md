---
name: review-explain
description: Reviewer-side explainer for a PR. Summarizes the change, maps each part of the diff to the stated intent, flags code the intent doesn't explain, checks the PR template's claims against facts pulled from the diff, and notes leads on pre-existing bugs nearby for review-nearby. Use when asked to explain, or start reviewing, a PR by number.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Explain $ARGUMENTS

Use the stage spec's quoted `cli` as <cli>, `toolRoot` as <root>, run id as R, workspace as <ws>, and pinned base/head. The coordinator owns lifecycle commands. Without a spec, read `<root>/skills/review-plan/references/direct.md`. Follow `output.rules`; direct calls read `<root>/skills/review-pr/output-rules.md`.

Read intent, files, source.diff, signals, callers, project and optional org-misses. Apply applicable rule IDs from signals. Leave plan, tests and revert/execution results closed. Read source using `git show SHA:path`, never moving refs or the checkout. Beyond changed files and listed callers, open at most `budget.limits.additionalFiles` non-test files (five without a spec). Excluded files need a specific claim or lead. Reuse valid evidence; record supporting excerpts and unchecked work (`limit`). Consult `<root>/skills/review-pr/evidence.md` when the API is unfamiliar.

Read `<root>/skills/review-pr/categories.md` for categories, evidence bars, copyable findings and source links. Verify all links against pinned code, including direct calls.

Write a concise `explain.md` containing:

- `## What it does`: at most five product-behavior bullets.
- `## Change map`: logical changes, each with a verified GitHub path:line link and its AC, decision, issue, mechanical support, or no explanation. Account for explicit expected paths and scope drift; the renderer owns the path-list mismatch finding.
- `## Removed behaviour`: the structured table below, retaining this exact heading.
- Findings for risky unexplained behavior, claim mismatches and removed effects. Mechanical unexplained refactors need no finding. State missing intent rather than inventing a reason.
- Claims checked against the diff: ok, mismatch, or unstated. Check callers omitted from blast radius; schema/backfill/order/rollback/nulls; env documentation/defaults; route permissions; send opt-outs; project signals and warnings; project claim checks; and decisions/deviations. A missing claim is unstated, not automatically false.
- Concrete file, command or scenario for each uncertainty the PR names. Raise a finding only where evidence supports one.
- `## Nearby leads`: suspected older failures with path:line, or `none`. Do not investigate or draft these here. Leave out style wishes and dependency-owned behavior. Preserve the heading for CLI routing.

## Removed effects

Account for every block in signals at the base, even if its signal excerpt was shortened. If context was cut, inspect source.diff and pinned source; never treat omission as proof of absence.

Compare effects, not calls. Follow each removed helper at least one level into our code; continue while its effects remain unclear. List each cache write/invalidation, request, event and state change separately. Locate the head replacement for each effect and verify it; “Reappears in” and comments claiming replacement are only leads.

Check whether each replacement runs in every old situation: mounted/unmounted screens, connected/disconnected sockets, first open, tabs, callers, job timing. “Yes, except…” means No. One replaced neighbor effect never accounts for a dropped effect.

Use one table row per effect: `What it did (base) | Now done by (head) | Same situations? | Verdict`. Merge only identical effects with identical verdicts. Link base and head locations. Batch code with no effect (types/imports/renames or state removed with its setter) in one Mechanical row.

The Verdict must begin exactly with:

- **Replaced**: same effect in every situation; no finding.
- **Fewer situations**: name the missed situation and user consequence in a Should fix; Blocker only for a proven normally reachable failure.
- **Dropped on purpose**: cite the intent or decision.
- **Dropped, not explained**: Should fix; Blocker only with a concrete failing scenario.
- **Mechanical**: no effect.

Never substitute “verify”, “check manually” or “finding below” for a verdict. Each Fewer situations or Dropped, not explained row needs its own applicable finding, later linked by row number in the report.

Each finding states scenario, evidence, category-specific consequence and action. A Blocker needs a demonstrated code defect at path:line; an unproven risk is Should fix phrased “verify X”. Preserve triggering project/org/change rule IDs. Summary, maps and nearby leads are not findings.

Return the artifact and finding counts. A direct explanation shows the explanation and findings and continues through the review entry when a plan or nearby lead exists.
