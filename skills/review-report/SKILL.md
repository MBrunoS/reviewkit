---
name: review-report
description: Consolidate structured findings and render the review report for an existing run.
user-invocable: false
disable-model-invocation: true
---

# Render a review draft

Use the stage spec's quoted `cli` as <cli>, `toolRoot` as <root>, run id R and workspace <ws>. The coordinator owns lifecycle commands. Follow `output.rules`; without a spec, read `<root>/skills/review-pr/output-rules.md` and resolve paths through the review entry.

Read `"<cli>" status R --json` and results only for stages that ran. Include skip reasons in the header. At Standard the renderer says what Standard leaves to Deep, and suggests `--deep` itself for a Blocker, removed behaviour not fully replaced, or a line under `## Needs Deep` in plan.md, explain.md or audit.md. Consolidate; don't investigate new risks at Standard. Add one `header` line suggesting `--deep` only for a risk the renderer can't see, such as auth, permissions, tenancy, schema or payments that routing didn't catch. The renderer supplies budget, Not checked and Incomplete from the ledger; do not repeat them or claim unchecked work was verified. Findings already proven survive optional-work limits. If incremental, first read `references/incremental.md`.

If explanation was skipped for trivial and plan.md is a single Trivial line, copy it to report-prose.json's trivial field, run report and check-review, and return. Otherwise require explain.md; never ship a report without its explanation.

Read `<root>/skills/review-pr/categories.md`. Aim around 60 lines (at Standard, `budget.output.reportLines`), using enough space to preserve each finding's scenario, consequence and fix. When the spec has `budget.output` (Standard), keep each finding's evidence and fix within its sentence counts; `check-report` warns past `reportLines`. Move overflow to Also noted rather than drop a finding. The required “What this PR does” and “How it's built” explain the change once; do not repeat them elsewhere. A Standard explain.md has no Change map: build “How it's built” from its “What the diff does” effects and “Not explained by the intent”, linking each path:line at head.

## Consolidate findings

Every explain/audit Blocker or Should fix and nearby Follow-up must survive as a finding, a merged duplicate citing both sources, or an Also noted entry. Never hide one in Check manually or drop it because testing is hard. Every Removed behaviour row with Fewer situations or Dropped, not explained must link to a Blocker or Should fix through `details[ID].removedBehaviour` (1-based data row numbers). A disputed finding still accounts for its linked gap. Preserve the `Removed behaviour: n not fully replaced` header count; check-report enforces row coverage.

For execute results, confirmed probes fully covering a case resolve its audit finding, or reduce it to an optional Test improvement; list the case as exercised locally. Defects supply independent findings and merge with matching audit findings. Inconclusive probes leave findings with their blocking reason.

Group by category, then H/M risk and blast radius. Dedupe by case/location, retaining the strongest category supported by evidence. Demote unproven Blockers to Should fix (“verify X”), and set `details[ID].raisedAs` to `"Blocker"` on each: at Standard these are the only claims the verifier checks. Evidence is a source-linked failing scenario, result or command; do not invent findings without evidence. Keep Should fix 5, Test improvement 3 and Follow-up 3 in the main sections; Blockers have no cap. Every overflow finding goes individually to Also noted. A disputed claim stays visible there and does not affect the verdict.

The report must stand alone after trim: no stage filenames, diffs, probe paths or plan IDs. Describe cases in words. Unfiled issues/<slug>.md drafts may be named; filed drafts use their issue URLs. Verify all source links at pinned commits as categories.md requires; base links identify removed code. Use What happens, Evidence, category-specific reason and Fix for each Blocker/Should fix, preserving uncertainty. No praise or style comments. Omit empty optional sections.

## Record and render

Pipe one finding object into `"<cli>" finding add R --json`: category, risk, path, inclusive startLine/endLine, short verbatim quote at head, rule, and evidence in words. Use a surviving head site for removed/nearby behavior and describe base evidence. Keep excerpts safe to share. Preserve applicable org:/project:/change: rule IDs. The renderer owns scope:expected-paths and recalculates it.

Write report-prose.json using `<root>/docs/the-report.md`: explanation, header, notes and details keyed by returned findingId. Include removedBehaviour row links. For each Should fix, including demoted Blockers, set sourceModels to every known originating model, from completed status stages, current session for new report claims, and prior review.json for carried claims. Merged claims retain all sources. Omit sourceModels if any source is unknown. For every finding, set sourceStages to the stages whose output raised it: plan and audit for a test gap, explain, nearby, execute, or report for a claim the report raised itself; carried claims keep their prior sourceStages. Omit it when unsure; never guess.

When the spec enables verification, first obtain `"<cli>" report R --verification-input --host <host>`. If candidates or exclusions exist, read `references/verification.md` and follow its independent batch protocol. Empty batches require no worker. An unavailable verifier leaves claims in place and the renderer notes missing verification. Never give the verifier stage outputs, ledger evidence or earlier conclusions.

Run `"<cli>" report R` and `"<cli>" check-review R`. Fix inputs and rerender on failure. The CLI owns verdict, counts, finding sections and links. Read the draft for clarity and the evidence bar before returning.
