---
name: review-explain
description: Reviewer-side explainer for a PR. Describes what the diff does before reading the stated intent, then compares the two, maps each part of the diff to the intent, flags code the intent doesn't explain, checks the PR template's claims against facts pulled from the diff, and notes leads on pre-existing bugs nearby for review-nearby. Use when asked to explain, or start reviewing, a PR by number.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Explain $ARGUMENTS

Use the stage spec's quoted `cli` as <cli>, `toolRoot` as <root>, run id as R, workspace as <ws>, and pinned base/head. The coordinator owns lifecycle commands. Without a spec, read `<root>/skills/review-plan/references/direct.md`. Follow `output.rules`; direct calls read `<root>/skills/review-pr/output-rules.md`.

Leave plan, tests and revert/execution results closed. Tests are every path matching the spec's `closed.tests` patterns, including test runner configuration such as `vitest.config.ts` or `jest.config.js`. Apply applicable rule IDs from signals. Read source using `git show SHA:path`, never moving refs or the checkout. Beyond changed files and listed callers, open at most `budget.limits.additionalFiles` non-test files (five without a spec), and when the spec sets `budget.limits.leads` (Standard), trace at most that many follow-up leads past them. When `spec.ultra.fullCallChains` is true, the chain and caller reads below do not count toward the additional-file limit. Excluded files need a specific claim or lead. Reuse valid evidence; record supporting excerpts and unchecked work (`limit`). Consult `<root>/skills/review-pr/evidence.md` when the API is unfamiliar.

Read `<root>/skills/review-pr/categories.md` for categories, evidence bars, copyable findings and source links. Verify all links against pinned code, including direct calls.

## 1. Describe the diff before reading the intent

Read source.diff, signals, callers and pinned source only. Leave `intent.md` and `files.md` closed, and take base and head from the spec, not meta.json. Write `explain.md` with only this section, before you open `intent.md`:

- `## What the diff does`: two to four sentences on what the change does, then one bullet per user-visible or system-visible effect (behaviour, data, requests, jobs, config, permissions), each with its `path:line` at head (plain text: the repository URL is in `intent.md`). Describe the code, not what it seems meant to do.

Keep this section as written: later steps add to `explain.md` and never reword it. A paraphrase the intent contradicts is a finding, not a typo. The paraphrase is blind whether explain runs in a subagent or inline: an inline explain is claimed before plan, so nothing in the session has read the intent yet. Only when the spec says `paraphrase.blind` is false (plan already began in this session, as on a trivial candidate or a resume) write it from the code anyway, and add the line `_Written after the intent was read._` under the heading.

## 2. Read the intent and compare

Now read intent, files, project and optional org-misses. At Standard, use the shared paths listed in files.md to name the dependent packages a change may affect. Dependency declarations identify candidates, so verify caller behavior separately when the claim needs it. Compare the inputs with the paraphrase:

- An effect the intent doesn't mention goes to the change map (Deep) or to Not explained (Standard). It is a finding only when it is risky.
- A claim the intent makes that the paraphrase doesn't support is a claims finding, with the same wording and category as the claim checks below: mismatch when the code does something else, unstated when the diff shows nothing either way.

## 3. Write the rest

The spec's `explainScope` sets how much to explain. Without a spec, use `full`.

- `full` (Deep and Ultra): every section below.
- `targeted` (Standard): no Change map. Analyze only removed behaviour, the claims the intent makes, and what signals flags (env vars, removed exports and routes, removed behaviour, project rule hits), plus the potential impact on packages listed under Shared paths touched. Replace the Change map with `## Not explained by the intent`: paraphrase effects the intent doesn't account for, or `none`. Keep hunk-level reading within those leads, and don't reason open-endedly past that scope. If you see a risk outside it, or a lead past your limits, put one line under `## Needs Deep` naming it instead of investigating; the report suggests `--deep` for it. Leave the section out when there is none.

When `mechanical.md` exists, run start found renames and proved each one: every hunk it lists is exactly its base lines with the names replaced. Describe each rename once, not hunk by hunk. Explain the hunks it lists as not part of a rename in full, whatever the scope: a real change can hide among renamed lines. An old name left at the head may be a missed rename: check each one. A rename that crosses a boundary can break a caller, stored data or another service the diff doesn't show: look for one, and write what you find as a finding.

Add to `explain.md`:

- `## Change map` (full only): logical changes, each with a verified GitHub path:line link and its AC, decision, issue, mechanical support, or no explanation. Account for explicit expected paths and scope drift; the renderer owns the path-list mismatch finding.
- `## Removed behaviour`: the structured table below, retaining this exact heading.
- Findings for risky unexplained behavior, claim mismatches and removed effects. Mechanical unexplained refactors need no finding. State missing intent rather than inventing a reason.
- Claims checked against the diff: ok, mismatch, or unstated. Check callers omitted from blast radius; schema/backfill/order/rollback/nulls; env documentation/defaults; route permissions; send opt-outs; project signals and warnings; project claim checks; and decisions/deviations. A missing claim is unstated, not automatically false.
- Concrete file, command or scenario for each uncertainty the PR names. Raise a finding only where evidence supports one.
- `## Nearby leads`: suspected older failures with path:line, or `none`. Do not investigate or draft these here. Leave out style wishes and dependency-owned behavior. Preserve the heading for CLI routing.

## Removed effects

Account for every block in signals at the base, even if its signal excerpt was shortened. If context was cut, inspect source.diff and pinned source; never treat omission as proof of absence.

Compare effects, not calls. Follow each removed helper at least one level into our code; continue while its effects remain unclear. List each cache write/invalidation, request, event and state change separately. Locate the head replacement for each effect and verify it; “Reappears in” and comments claiming replacement are only leads.

When `spec.ultra.fullCallChains` is true, trace each removed call through repository-owned callees at the pinned base, and trace the replacement from its head callers through to the equivalent observable effects. Follow each reachable branch beyond the first hop until it reaches an effect or a boundary such as an external dependency. Track visited call sites to terminate cycles. Separately, for each changed signature, search both pinned trees across the repository for all non-test callers, including imports under aliases, re-exports and local wrapper paths. Treat `callers.md` as a starting list. Enumerate candidate paths before opening them so the test paths stay closed. Check each call site against the old and new contract, including arguments, return values and error handling. Under `## Call chains and callers`, give the pinned source links for the side-effect paths and any caller whose behavior changed. Record unresolved dynamic dispatch or inaccessible code as unchecked with the observed reason and cite the last verified hop. Use the normal removed-behaviour table and finding rules for gaps supported by the trace.

Check whether each replacement runs in every old situation: mounted/unmounted screens, connected/disconnected sockets, first open, tabs, callers, job timing. “Yes, except…” means No. One replaced neighbor effect never accounts for a dropped effect.

Use one table row per effect: `What it did (base) | Now done by (head) | Same situations? | Verdict`. Merge only identical effects with identical verdicts. Link base and head locations, with the file's path in each. The reading guide settles a removal only from the base cell: link each removed block at its first line (`path:line` or a pinned link), or the file stays Read closely. Batch code with no effect (types/imports/renames or state removed with its setter) in one Mechanical row.

The Verdict cell must begin with one of these words, written plain (no bold, italics or code): `Replaced: …`, not `**Replaced**: …`. The report's render refuses any other start.

- Replaced: same effect in every situation; no finding.
- Fewer situations: name the missed situation and user consequence in a Should fix; Blocker only for a proven normally reachable failure.
- Dropped on purpose: cite the intent or decision.
- Dropped, not explained: Should fix; Blocker only with a concrete failing scenario.
- Mechanical: no effect.

Never substitute “verify”, “check manually” or “finding below” for a verdict. Each Fewer situations or Dropped, not explained row needs its own applicable finding, later linked by row number in the report.

Each finding states scenario, evidence, category-specific consequence and action. A Blocker needs a demonstrated code defect at path:line; an unproven risk is Should fix phrased “verify X”. Preserve triggering project/org/change rule IDs. Summary, maps and nearby leads are not findings.

Return the artifact and finding counts. A direct explanation shows the explanation and findings and continues through the review entry when a plan or nearby lead exists.
