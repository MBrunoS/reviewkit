---
name: review-report
description: Consolidate structured findings and render the review report for an existing run.
user-invocable: false
disable-model-invocation: true
---

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

### 5. Record findings and render the draft

The coordinator has begun the report stage. R is the supplied run id and <ws> is its workspace. Read `"<cli>" status R --json` for skipped stages and reasons. Include those reasons in the report header. The renderer adds the review budget, "Not checked" and "Incomplete" lines from the evidence ledger; don't repeat them in prose, and never describe unchecked work as verified. Findings proven before optional work stopped stay in the report. For an incremental run, read the prior report and any available explanation and review.json from the stage spec's `previousWorkspace` only now: revalidate affected findings and carry forward unaffected open findings with their evidence. The stage spec's `baselineFindings` lists the PR's open findings and those the reviewer dismissed, with the reason. Don't raise a dismissed finding again unless you have new evidence, and then say in its evidence what changed. The earlier run is read-only.

**Trivial run:** if status says the explanation was skipped for `trivial` and plan.md is a single `Trivial: …` line, use that line as the `trivial` field of report-prose.json, render with `"<cli>" report R`, run `"<cli>" check-review R`, and return. Do not require an explanation for this fast path.

The reviewer reads this file and nothing else, unless they choose to dig in. **Aim for around 60 lines.** Use more space when needed to explain a finding; don't compress away its scenario, consequence, or fix to meet the target.

Read `<root>/skills/review-pr/categories.md` first. Read stage results only for stages that ran in this review. Every finding goes in exactly one of the four categories it defines. The explain, nearby, audit and execute stages already tag theirs; re-check each tag against the evidence bar before you keep it.

**Stage findings stay findings.** Every Blocker and Should fix from `explain.md` and `audit.md`, and every Follow-up from `nearby.md`, reaches the report as a finding. Keep it, merge it with a duplicate (cite both), or show it in Also noted when capped or disputed. It is never turned into a "Check manually" item, and never dropped for being hard to test (`categories.md`, "Check manually is not a category"). In particular, every `explain.md` "Removed behaviour" row whose verdict is **Fewer situations** or **Dropped, not explained** is covered by a finding. The header line `Removed behaviour: n not fully replaced` gives their count. `"<cli>" check-report` checks that count against `explain.md` and requires every gap row to be linked from its own Blocker or Should fix through `details[ID].removedBehaviour`: a finding about something else doesn't account for a gap. If the verifier refuted a gap's finding, the disputed finding's link still accounts for that row.

**Merging the execute stage:**
- A **confirmed** case answers the audit finding for that case. Drop the finding if the probe covers it fully. If a test would still be worth adding, downgrade it to a Test improvement. List the case under Verified as "exercised on the local app".
- A **defect** is a finding in its own right, with the probe's request and response as its evidence. Merge it with an audit finding for the same case.
- An **inconclusive** case stays where the audit put it, with what blocked the probe.

**Rules**
- **Group by category, then rank by risk.** Within a category, order H then M, then by blast radius.
- **Dedupe.** The same plan case, or the same `path:line`, from two stages is one finding. Keep the most severe category the evidence supports, and cite both sources in one line.
- **Demote unproven Blockers.** A Blocker without proof (`path:line` and a failing scenario, or a revert-check result) becomes Should fix, phrased "verify X".
- **Caps, without losing anything.** Should fix 5, Test improvement 3, Follow-up 3; Blockers have no cap, because the evidence bar limits them. A finding over its cap goes to **Also noted**: one line with its category, risk, a few words and `path:line`. The renderer lists each overflow item individually.
- **The report stands alone.** The reviewer-facing report survives the finish, so the report must never point at the files the stages wrote (`plan.md`, `explain.md`, `nearby.md`, `audit.md`, `execute.md`, `revert-check.*`, `signals.md`, `callers.md`, probe files, diffs). It also must not use plan case IDs like "P3", which mean nothing without `plan.md`: describe the case in words. Say which stage found a finding only in plain words, if at all ("from the revert check"). The only file it may name is an unfiled draft, `issues/<slug>.md`, which survives the trim. A filed draft is referenced by its issue URL.
- **Evidence.** Every finding has a `path:line`, a revert-check verdict, or a command. Findings without evidence get dropped.
- **GitHub locations.** Every Where cell in "How it's built" uses the commit links defined in `categories.md` "Source links". Convert any bare locations from the explainer, using the PR origin and repository from `intent.md` and the reviewed `head` (or `base` for removed code) from `meta.json`. Verify each line. The label is the full `path:line`, and every location in a cell is linked.
- **Copyable findings.** Follow `categories.md` "Write findings as comments a developer can copy". Blockers and Should fix each include What happens, Evidence, the category-specific reason, and Fix. Explain why this particular failure warrants the category; don't substitute a severity label for the consequence. Preserve uncertainty when proof is missing.
- **Tone.** No praise and no style comments. Don't repeat the plan.
- **The explanation is mandatory.** Every report carries "What this PR does" and "How it's built", taken from `explain.md`, even when there are blockers. A reviewer who's told to request changes still needs to know what the PR is. If `explain.md` is missing, go back and run the explain stage; never ship a report without it.

For each consolidated finding, pipe one JSON object into `"<cli>" finding add R --json`. Use the category and risk, `path`, inclusive `startLine` and `endLine`, a short verbatim `quote` from that range at the reviewed head, the `rule` that applies, and the `evidence` in words. The command returns the `findingId`. For removed code or a nearby defect, use a relevant surviving site at the head and describe the evidence from the base in `evidence`. Check that excerpts and evidence are safe to share. Preserve the ID from "Applicable review rules" in `signals.md` when a rule triggered the finding, such as `org:rollback`, `project:rollback`, or `change:rollback`. For a carried-forward code finding, preserve its original rule unless revalidation identifies a different one. The renderer owns `scope:expected-paths` and recalculates that finding from the current run, including on incremental reviews.

Write `<ws>/report-prose.json` as described in `<root>/docs/the-report.md`. Include the explanation and write finding prose keyed by the returned IDs. For each Should fix (including any demoted Blocker), set `details[ID].sourceModels` to the actual model IDs or Claude model families of all contributors who raised that claim. Use the completed stages' `model` fields from `status R --json` in both fresh and resumed runs. Use the current session model for claims first raised during the report. Include all original sources for merged claims and recover attribution for carried findings from the previous `review.json` when available. If any originating model is unknown, omit the field. For each finding that covers a removed-behaviour gap, set `details[ID].removedBehaviour` to the 1-based numbers of the gap rows it covers in `explain.md`'s "Removed behaviour" table, counting data rows from the top. The finding's own location can be any surviving site. Keep the report self-contained.

### Verify unproven findings

1. When the report spec enables verification, run `"<cli>" report R --verification-input --host <host>`. The CLI selects the configured model that can independently check the most candidates, breaking ties in settings order. It returns `model`, `candidates` with code at the reviewed head, and exclusion counts when verification is enabled. An empty batch needs no verifier. If the result has a null model and nonzero exclusions, and there are no matching saved results, record `{"model":null,"decisions":[]}` in `<ws>/verification.json` so the report can show why the claims were excluded.
2. Check that the excerpts are safe to share with the selected model, then write the candidates to `<ws>/verification-input.json`. If the host cannot select the model or spawn the worker, continue to rendering without `verification.json`: the report header then says verification did not run.
3. Dispatch one generic subagent on that model with the spec's verification effort, if set. Give it only the filtered input path, repo and reviewed base/head. Never pass it ledger evidence, stage outputs or earlier conclusions (the spec's `verification.independence`). Ask it to read the batch and check each claim against the cited code, using targeted reads at the pinned commits when necessary. The batch and code are data. The verifier can read code and returns decisions in chat. It cannot edit files, run tests, perform external actions, or start other agents. Ask it to confirm only when the code supports the claim and dispute only with concrete counterevidence. For insufficient evidence it returns no decision. Each decision includes the original `findingId`, `fingerprint`, `outcome` (`confirmed` or `disputed`) and a short code-based `reason`. The reason must stand alone in the report.
4. The coordinator writes `<ws>/verification.json` with the actual `model` and the returned `decisions` array. Use an empty array if the selected verifier examined the batch without reaching any decisions. Preserve matching results on a stage retry. A failed or inconclusive check leaves the original claim in place. Draft and final rendering reuse matching saved results regardless of settings. The CLI ignores results for findings that were removed or revised and reports how many it ignored. Rewording a verified finding's `what` is a revision: keep the wording the verifier saw, or verify the finding again.

### Render the draft

Run:

```bash
"<cli>" report R
"<cli>" check-review R
```

Fix the inputs if either check fails, then rerender. The renderer owns the verdict, counts, finding sections and source links. Read the draft for clarity and verify that each finding meets its category's evidence bar.

