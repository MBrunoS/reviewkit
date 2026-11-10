---
name: review-pr
description: Full reviewer-side PR review in two phases. First the agent plans tests blind to the PR's tests while a background subagent explains the change, audits the tests with a revert check, probes unverified cases on a locally running copy of the PR, drafts the report, and can hand the reviewer a running app with seeded data and a checklist. Then, with --finish, it merges the reviewer's results into the final report. Use when asked to review a PR by number.
disable-model-invocation: true
argument-hint: <pr-number> [--finish] [--quick | --deep] [--since-last] [--post]
---

# Review PR: $ARGUMENTS

The first number in `$ARGUMENTS` is the PR (**N** below). The optional flags:
- `--finish`: skip to **Phase B**. The reviewer has done the hand-off checks.
- `--quick` / `--deep`: override the automatic review level. They are mutually exclusive.
- `--since-last`: review commits added since the last completed review, when it can be reused.
- `--post`: offer to post the report as a PR comment, at the end of Phase B.

This is advisory. Never approve, request changes, or merge.

**Paths.** `reviewkit` is the review tool's command, run from the repository under review. `<root>` is where the tool is installed: run `reviewkit root` once and use its output wherever a path below starts with `<root>`. If `.reviewkit/project.md` exists in the repository, every stage reads it: it holds the project's own risk areas and conventions.

**The run.** Each review of the PR is a **run**, recorded by the tool: `reviewkit run start N` (step 1) prints its id, **R** below (such as `42-3`: PR 42, its third run), and its folder, **`<ws>`** below (`.review/pr-42/runs/3/`). Every file named below is in `<ws>`. A run moves through its stages with `reviewkit stage begin|done R <stage>`, which refuses a step out of order. Every stage skill marks its own begin and done; you mark only the report, the hand-off's begin and the finish. When a stage skill says `$ARGUMENTS`, give it R. `reviewkit status N` shows a PR's runs and where each one stands.

**Which stages run.** Before anything else, run:

```bash
reviewkit settings
```

It prints, for this repository, whether to use subagents and whether each optional stage runs (`nearby`, `revertCheck`, `execute`, `handoff`), each with `run` and, when off, a `reason`. Plan, explain, audit and the report always run. Follow it exactly:
- **`subagents: false`:** run explain and nearby yourself, inline (see "No subagents?" below).
- **A stage with `run: false`:** skip it, and add one line under the report's header: `Skipped: <stage> (<reason>)`, one entry per skipped stage, comma-separated. The reasons are the reviewer's own choice or that the project's notes don't say how to run its app.
  - `run start` already records these as skipped, with their reasons: `reviewkit status R` lists them.
  - `nearby` off: no scout, no `nearby.md`; leads from plan and explain go to the report's Also noted, unproven, marked "not checked at the merge base".
  - `revertCheck` off: the audit maps tests to the plan without it. No test counts as "verified by revert".
  - `execute` / `handoff` off: Execute (4b) and the hand-off (6) start the PR head locally, which needs a `## Running the app` section in `.reviewkit/project.md`. Without them, skip 4b, put what a person has to check under "Check manually" / "On device" without offering to prepare it, and go straight from the report to Phase B.

**Two phases.** Phase A (stages 1–6) is the agent's work. It ends by **offering** the reviewer a running copy of the PR with the data in place and a checklist. That costs CPU and memory, a mobile bundler and a device most of all, so the reviewer chooses what to start, or declines and finishes at once. After a hand-off, recommend recording results on disk and starting Phase B with `/review-pr N --finish` in a fresh session to avoid reloading Phase A context. A reviewer who says they are done here can still finish here. Everything Phase B needs is on disk in `<ws>`, and the run's record says where it stands. If Phase A finds nothing for a person to check, go straight on to Phase B without waiting.

## Who runs what

You run plan, audit, execute, the report and the hand-off **yourself, in this session**, in that order. Reuse the diff and code already in context. When the explanation is inline, reuse its caller and removal evidence during the audit. Splitting them into subagents was tried on a real PR: each one cold-started and re-read the PR, and the run cost about three times the tokens with no gain in time.

Two stages can use background subagents:

| Stage | Skill | Agent (Claude / Codex) | Default model (Claude / Codex) | Needs | Writes |
|---|---|---|---|---|---|
| explain | `review-explain` | `review-explainer` / `review_explainer` | Sonnet (Opus for Deep) / gpt-6-luna (gpt-6.1-sol for Deep) | workspace | `explain.md` |
| nearby | `review-nearby` | `review-scout` / `review_scout` | Haiku / gpt-6-luna | plan, explain | `nearby.md`, `issues/*.md` |

Use the `Explanation:` line from `reviewkit run start` to route the explanation. Quick reviews and Deep reviews with up to 64 KiB of visible source and test diff run inline after planning. When the line says the background explainer is eligible and subagents are enabled, use `review-explainer-deep` on Claude or `review_explainer_deep` on Codex for Deep. For a small Deep review, a separate second opinion is justified only for a specific unresolved high-risk question after the inline pass. Ask that agent to check only the named question in the relevant paths. Update the existing explanation with any new evidence. The agent definitions (`<root>/agents/claude/review-*.md`, `<root>/agents/codex/review-*.toml`, installed with the model the reviewer picked) only point at the skill, so the skill stays the one source of truth. If the runtime can't find an agent by that name, it wasn't installed: run that stage inline.

**Rules for the subagents:**
- Give each stage agent only the run id, R. Read the stage file when you need its evidence. For the optional focused second opinion, ask for only the evidence that resolves the question, and tell it the explain stage is already done, so it runs no `reviewkit stage` command.
- **Never poll.** No `sleep`, no repeated status or file checks: every check is a full model turn over your whole context. Rely on the runtime telling you an agent finished, or, where it can't, check once at the stage boundaries named below, and block on the runtime's wait only before the report.
- Never message a running agent. If its file is wrong, fix that in the report.

**The plan is written blind.** Nothing in this session may read the PR's tests before `plan.md` exists: you can't un-read a test, and a plan written after seeing them only repeats what the author thought of. So plan comes first, and you open `tests.diff` only in the audit.

**No subagents?** (`subagents: false`, or a runtime without them.) Run explain and nearby yourself too: plan, explain, nearby, audit, execute. Explain still comes before you read any test.

## Phase A

### 1. Workspace and revert check

```bash
reviewkit run start N
```

Pass the requested `--quick`, `--deep` or `--since-last` flags to the command. Stop if it fails. Its first line names the run, R, and its workspace, `<ws>`. If it reports that there are no new commits, show the report of the run it names (its path is printed) and stop. If it falls back to a full review, tell the reviewer why.

If it refuses because another run is already reviewing this head, another session may be on it. Tell the reviewer which run, and when it started. Rerun with `--join` only if they say to continue that run here, or with `--replace` only if they say that session is gone. Never pick for them.

When `run start` builds a workspace, run every stage required for this review and write a fresh report. A matching head and merge base only let you reuse the completed report when `--since-last` reports no new commits. A full rerun of the same head is a new run, useful for comparing review workflows and token usage.

Show the printed level, reason, explanation routing, and estimate lines before starting any review stage or background task, including the line about how token counts are estimated: copy them, don't restate the numbers. When confirmation is required, say why in the printed words, then ask whether to continue, use Quick (show its estimate), or stop. Wait for an explicit choice. If the reviewer chooses Quick, rerun `run start` with `--quick` replacing `--deep`, retaining `--since-last` if requested, and adding `--replace`: the Deep run never started a stage, so it's replaced, not continued. That choice authorizes the displayed Quick estimate. If Quick is already selected, offer continue or stop.

- **Quick:** plan, explain and audit inline. Skip nearby and execute and record Quick as their skip reason when they would otherwise run.
- **Standard:** use the normal stages and settings.
- **Deep:** follow the explanation routing above. Run nearby and execute when enabled and supported. Respect stage and subagent opt-outs at every level.

If `meta.json` says `incremental: true`, its `base` is the last reviewed head and `mergeBase` is the PR's actual merge base. `run start` printed the run this one builds on: `Previous review: run <id>, workspace <prev>`. The diffs, plan, explanation, audit and revert check focus on that delta. The nearby stage still uses `mergeBase` to prove that something predates the PR. Reuse the relevant cases from the last plan before writing the new plan. Read **only** `<prev>/plan.md` before the plan exists. That run is finished, so its folder never changes: read it, never write to it.

After audit, read `<prev>/explain.md` and `<prev>/report.md` to update the PR-level summary and findings. Revalidate prior findings whose scenario, code or evidence the delta affects, including new tests that address them. Carry forward unaffected open findings with their original evidence, and remove resolved findings only when the new evidence supports it. Describe the reviewed commit range and distinguish earlier verification from results reproduced in this round. Preserve unresolved findings about earlier removals as findings, while the removed-behaviour count describes the removals examined in this round. Keep the updated plan, explanation and report cumulative enough to serve as the baseline for the next round.

If `<ws>/meta.json` has `"trivialTicked": true` and `intent.md` has no "Marked trivial, but touches runtime code" line, run only the plan stage. Its trivial fast path decides. If it confirms trivial:
1. `reviewkit stage skip R explain audit execute nearby handoff --reason trivial`
2. `reviewkit stage begin R report`, copy that one line to `report.md`, run `reviewkit check-report R --trivial`, then `reviewkit stage done R report`.
3. `reviewkit stage begin R finish`, record usage with `reviewkit usage R --line --record` if available, run `reviewkit cleanup --trim R --keep-review`, then `reviewkit stage done R finish`.
4. Print the one-line report and stop.

The non-trivial report validator does not apply to this fast path.

Otherwise, unless `revertCheck` is off, start the revert check now, **in the background** if your tool can; it takes 1–3 min and needs nothing from the plan or explain stages:

```bash
reviewkit revert-check R
```

If you can't background it, the audit runs it.

### 2. Explain, in the background

If the selected level, explanation routing, and settings call for a background explainer, spawn it now. Otherwise run the explanation inline immediately after the plan and before opening the PR tests.

### 3. Plan

Follow `<root>/skills/review-plan/SKILL.md` with R in place of `$ARGUMENTS`. Its run already exists; it marks the plan's begin and done. Obey its reading rules exactly, then write `plan.md`.

### 4. Audit

The audit skill runs `reviewkit stage begin R audit` before anything reads the PR tests; it refuses until `plan.md` is done. All test inspection, revert-check polling, and focused PR probes belong here, unless the probe uses the running app during execute.

Follow `<root>/skills/review-audit/SKILL.md`. Reuse the revert check from step 1 rather than running it again. If it's still running, wait for it here. Before writing `audit.md`, record a result or a specific blocker for every high-risk audit check. For app checks reserved for execute, record that assignment. Finish any remaining focused PR probes before leaving the audit.

### 4b. Execute (projects with a runnable app)

When `execute` is off, the run already has it skipped: write `Executed: skipped` in the report's header (the `Skipped:` line says why). Otherwise follow `<root>/skills/review-execute/SKILL.md`, which marks the stage, and write `execute.md`. It probes at most 6 cases and stops by itself when none qualifies. It stops the app when done, so nothing runs while the reviewer reads the draft and decides. If the app won't start, say so in the report's header: nothing was executed, and no hand-off is offered either.

If nearby is enabled, include concrete leads from `execute.md` in the nearby stage. A Follow-up needs base proof.

### 4c. Collect the explanation and triage nearby leads

Wait for the background explanation if it is still running. Use its existing findings and caller evidence before doing another code read. Batch independent evidence reads into one tool call and return only the needed excerpts.

Only after the audit is done for this run and execute has finished or been skipped, triage nearby leads when enabled for this review level. Look only at the lead sections of the plan, explanation, and execution notes. Start with the highest-risk concrete failure that can be checked in a focused merge-base read. If there is no such lead, run `reviewkit stage begin R nearby`, record that in `nearby.md`, run `reviewkit stage done R nearby`, and skip the scout. Otherwise run the nearby skill inline when subagents are off or the explanation ran inline. For a background scout, pass R and wait. In either case the agent doing the work must successfully run `reviewkit stage begin R nearby` before investigating any lead. Apply the nearby skill's investigation limit in either case.

### 5. Draft `<ws>/report.md`

Run `reviewkit stage begin R report` immediately before drafting the report, after investigation and verification. It refuses while an earlier stage, such as a background explainer, hasn't finished: wait for it, then run it again. Reading `categories.md` earlier is fine and does not mark the start of report writing.

The reviewer reads this file and nothing else, unless they choose to dig in. **Aim for around 60 lines.** Use more space when needed to explain a finding; don't compress away its scenario, consequence, or fix to meet the target.

Read `<root>/skills/review-pr/categories.md` first. Read stage results only for stages that ran in this review. Every finding goes in exactly one of the four categories it defines. The explain, nearby, audit and execute stages already tag theirs; re-check each tag against the evidence bar before you keep it.

**Stage findings stay findings.** Every Blocker and Should fix from `explain.md` and `audit.md`, and every Follow-up from `nearby.md`, reaches the report as a finding: kept, merged with a duplicate (cite both), or moved to Also noted by the caps. It is never turned into a "Check manually" item, and never dropped for being hard to test (`categories.md`, "Check manually is not a category"). In particular, every `explain.md` "Removed behaviour" row whose verdict is **Fewer situations** or **Dropped, not explained** is covered by a finding. The header line `Removed behaviour: n not fully replaced` gives their count. `reviewkit check-report` checks that count against `explain.md`, refuses free-text verdicts there, and refuses a report with gaps but no Blocker or Should fix.

**Merging the execute stage:**
- A **confirmed** case answers the audit finding for that case. Drop the finding if the probe covers it fully. If a test would still be worth adding, downgrade it to a Test improvement. List the case under Verified as "exercised on the local app".
- A **defect** is a finding in its own right, with the probe's request and response as its evidence. Merge it with an audit finding for the same case.
- An **inconclusive** case stays where the audit put it, with what blocked the probe.

**Rules**
- **Group by category, then rank by risk.** Within a category, order H then M, then by blast radius.
- **Dedupe.** The same plan case, or the same `path:line`, from two stages is one finding. Keep the most severe category the evidence supports, and cite both sources in one line.
- **Demote unproven Blockers.** A Blocker without proof (`path:line` and a failing scenario, or a revert-check result) becomes Should fix, phrased "verify X".
- **Caps, without losing anything.** Should fix 5, Test improvement 3, Follow-up 3; Blockers have no cap, because the evidence bar limits them. A finding over its cap goes to **Also noted**: one line with its category, risk, a few words and `path:line`. Keep that list to about 8 lines. Only L-risk items beyond it may be collapsed into "+n more low-risk test gaps", and nothing above L ever is.
- **The report stands alone.** The reviewer-facing report survives the finish, so the report must never point at the files the stages wrote (`plan.md`, `explain.md`, `nearby.md`, `audit.md`, `execute.md`, `revert-check.*`, `signals.md`, `callers.md`, probe files, diffs). It also must not use plan case IDs like "P3", which mean nothing without `plan.md`: describe the case in words. Say which stage found a finding only in plain words, if at all ("from the revert check"). The only file it may name is an unfiled draft, `issues/<slug>.md`, which survives the trim. A filed draft is referenced by its issue URL.
- **Evidence.** Every finding has a `path:line`, a revert-check verdict, or a command. Findings without evidence get dropped.
- **GitHub locations.** Every Where cell in "How it's built" uses the commit links defined in `categories.md` "Source links". Convert any bare locations from the explainer, using the PR repository from `intent.md` and the reviewed `head` (or `base` for removed code) from `meta.json`. Verify each line. The label is the full `path:line`, and every location in a cell is linked.
- **Copyable findings.** Follow `categories.md` "Write findings as comments a developer can copy". Blockers and Should fix each include What happens, Evidence, the category-specific reason, and Fix. Explain why this particular failure warrants the category; don't substitute a severity label for the consequence. Preserve uncertainty when proof is missing.
- **Tone.** No praise and no style comments. Don't repeat the plan.
- **The explanation is mandatory.** Every report carries "What this PR does" and "How it's built", taken from `explain.md`, even when there are blockers. A reviewer who's told to request changes still needs to know what the PR is. If `explain.md` is missing, go back and run the explain stage; never ship a report without it.

**The verdict line** sits under the title and answers "can this merge?" in one glance:

| Situation | Wording |
|---|---|
| Any Blocker | "**n blockers**: recommend requesting changes" |
| Otherwise, any Should fix | "nothing blocks; **n asks** before approving" |
| Otherwise | "nothing blocks; no asks" |

It's advisory, never an approval or a rejection.

```markdown
# Review: PR #N, <title>
**n blockers · n should fix · n test improvements · n follow-ups**: <verdict wording>
Intent: clear | vague | missing · Plan: X cases (H: n) · Tests: n verified by revert, n weak, n missing · Executed: n confirmed, n defect · Not run here: <needs DB n / e2e n / devices>
Removed behaviour: n not fully replaced
Skipped: <stage> (<reason>), … (only when a stage was skipped)

## What this PR does
- <at most 5 bullets in product terms, from explain.md "What it does">

## How it's built
| Change | Where | Why (AC / decision) |
|---|---|---|
| <at most 6 rows: the explainer's change map, merged into logical changes> | [full/path:line](https://github.com/OWNER/REPO/blob/HEAD_SHA/full/path#Lline) | AC1 |

## Focus
<1–2 sentences: where this PR's real risk is, and what to spend review time on.>

## Blockers
1. **[H] <behavior or consequence>**
   **What happens:** <trigger, expected behavior, actual failure>
   **Evidence:** <GitHub source link and what it shows, or command/test result>
   **Why this is a blocker:** <concrete consequence that warrants requesting changes>
   **Fix:** <smallest change and expected result>

## Should fix
1. **[H] <behavior to verify>**
   **What happens:** <scenario and what remains unknown>
   **Evidence:** <GitHub source link or observed result and what it does or doesn't prove>
   **Why ask before approving:** <consequence of leaving this uncertainty unresolved>
   **Fix:** <cheapest check or change, with the expected result>

## Test improvements
- **[M] <behavior the assertion misses>**: <scenario, linked evidence, consequence, and assertion to add; explain why optional>

## Follow-ups
- **[M] <failure>**: <scenario, linked base evidence, consequence, and suggested fix; explain why separate>. Draft: `issues/<slug>.md` (or "already #1234").

## Verified
- **[H] <the case, in words>**: `<test file>` › <test name> fails on revert: "<first line of the failure>"
- **[H] <the case, in words>**: exercised on the local app: `POST /api/…` as <role> → 403, no row written

## Checked by hand
- **[H] <the check, in words>**: checked by the reviewer on the local app: <what they saw> _(added in Phase B)_

## Check manually
- <case>: <exact steps in the web UI> _(only what a person has to observe; never a gap the code already shows)_

## On device
- **iOS:** … · **Android:** … · **Either:** …

## Also noted
- Test improvement [M]: <consequence and action in a complete sentence, with a GitHub source link>
- +n more low-risk test gaps
```

Leave out any section with nothing in it, including Also noted. "Checked by hand" only exists after Phase B. The verdict line, "What this PR does" and "How it's built" are always there.

Then run:

```bash
reviewkit check-report R
```

It fails when the verdict or explanation is missing, a Where location lacks a matching GitHub commit/line link, a Blocker or Should fix lacks a required field, or template placeholders remain. It checks structure, not whether the prose or evidence is convincing: re-read each finding for clarity and category justification. Fix `report.md` and rerun until it prints `report.md ok`. Then run `reviewkit stage done R report`.

### 6. Offer the hand-off, then run what the reviewer picks (projects with a runnable app)

When `handoff` is off, the run already has it skipped: go to Phase B, since the report already lists the manual checks. Otherwise run `reviewkit stage begin R handoff` before preparing the hand-off.

**6.1 List the checks** a person would do, following steps 1 and the kinds in `<root>/skills/review-handoff/SKILL.md` (web, device by platform, staging only), without starting or seeding anything. If there are none, say so in one line, run `reviewkit stage done R handoff`, and go straight to Phase B.

**6.2 Ask.** Show the whole draft `report.md`, then the checks grouped by kind with a count and one line each, then ask which to prepare:
- **Web:** start the app with its web client and seed the web checks.
- **Device:** start the app (no web client), seed the device checks and give the bundler command. Say which platform each check needs, and that the bundler plus a simulator or emulator is the heavy part.
- **Both.**
- **None:** finish now. The checks stay in the report under "Check manually" / "On device" as not checked in this review.

Offer only the options that have checks. Staging-only checks are never prepared; they're listed for after deploy. Wait for the answer. Never start the web app or seed anything before it.

**6.3 On "none":** run `reviewkit stage done R handoff`, then go to Phase B.

**6.4 Otherwise:** follow `<root>/skills/review-handoff/SKILL.md` for the kinds the reviewer picked only. It starts the app (its web client only when web was picked), seeds the data, writes `checklist.md`, and adds the `**Hand-off:** pending` line under the verdict.

Your message at the end of Phase A, in this order:
1. The whole draft `report.md`, so the reviewer knows what the PR is and what's already established before they start clicking.
2. The checklist, with the web URL, the logins and the mobile command.
3. Recommend recording results in `checklist.md` and running `/review-pr N --finish` in a fresh session. A reviewer can also provide their results and say "done" here.

The hand-off skill marks its stage done once `checklist.md` is written.

Then **stop and wait**. Don't trim, don't stop the app, don't file or post anything yet.


## Phase B

### 7. Finish (`--finish`, or the reviewer says they're done)

**Find the run.** In this session R is already known. In a fresh session run `reviewkit status N`: the run to finish is the newest `active` run whose next stage is `finish`. If there is none, stop and say what `status` shows. A report is in its own run's folder, so it always belongs to that run's head. If a newer run of the PR exists (status marks the older one `stale`), tell the reviewer: finishing R records the review of R's head, not of the newer one. Go on only if they say so.

Then run `reviewkit stage begin R finish`.

If `report.md` has no `**Hand-off:** pending` line, there was nothing to hand off: go to step 7.3.

**7.1 Collect the results.** Read `checklist.md`, then add what the reviewer said in this session. Where the two disagree, the chat wins, because it's newer. A check with no result counts as **not done**. Before merging, ask the reviewer once about any H-risk check left undone; then take their answer as it is.

**7.2 Merge them into `report.md`:**
- **Pass:** goes under a `## Checked by hand` section: "**[H] <the check, in words>:** checked by the reviewer on the local app: <what they saw>". It answers the "Check manually" or "On device" item it came from, so remove that item. If it answered a Should fix ("verify X"), drop that finding, or downgrade it to a Test improvement if a test is still worth adding.
- **Fail:** a finding, with the reviewer's steps and what they saw as its **Evidence**. If the failing behaviour is the PR's own (an AC not met, or a regression on a path the diff changed), it meets the Blocker bar: the steps are the failing scenario. Otherwise it's a Should fix, phrased "verify X", or a Follow-up when it's older than the PR (the base-proof rules in `review-nearby` apply before drafting an issue).
- **Not done or skipped:** stays in "Check manually" / "On device", marked "not checked in this review".
- **Staging only:** stays in "Check manually", headed "On staging after deploy".
- Recompute the verdict line and the counts from the final findings. Remove the `**Hand-off:** pending` line.

The report still stands alone: never mention `checklist.md`, the seeded ids or the app's URLs, which all go away with the trim. Describe what was checked in words.

Run, and fix until it prints `report.md ok`:

```bash
reviewkit check-report R --final
```

**7.3 Close out.** Do these in order. Anything posted to GitHub is visible to the whole team, so it happens only after the reviewer says yes in this session, having seen exactly what will be sent.

1. **Issue drafts.** If `issues/` has drafts, always offer to file them; no flag is needed. Go one at a time: show the title and first lines, and ask.
   - Check the label first: `gh label list --search found-in-review`. Add `--label found-in-review` only if it exists. If it doesn't, tell the reviewer, and don't create it.
   - On yes: `gh issue create --title "<title from line 1>" --body-file <the rest of the file>`. Write the URL into `report.md`, and append `Filed: <url>` as the draft's last line.
   - A declined draft stays next to the report until the PR closes, then goes with it.
2. **What the review cost.** Run once:

   ```bash
   reviewkit usage R --line --record
   ```

   It reads the agent's session logs and prints one `Usage: …` line. Add it as the last line of `report.md`, after a blank line. If it fails, leave the line out and don't retry or investigate: it only reads logs, so there's nothing to fix.
For a requested same-head benchmark, compare the completed findings against the earlier run's `report.md` only after recording the new usage. Verify with `reviewkit status N` that the earlier run has the same head, and call out earlier blockers that the new review omitted or downgraded. Keep this comparison separate from the review's findings and usage.

3. **`--post`** (only if passed): show the report and ask "Post this as a comment on #N?". The `Usage:` line is for the reviewer, so it isn't posted. On yes:

   ```bash
   grep -v '^Usage: ' "<ws>/report.md" | gh pr comment N --body-file -
   ```

4. **Trim the workspace:**

   ```bash
   reviewkit cleanup --trim R --keep-review
   ```

   Then run `reviewkit check-report R --final` again. It confirms every `issues/…` the report names still exists, and that nothing points at a deleted file. Then mark the review finished:

   ```bash
   reviewkit stage done R finish
   ```

   The trim keeps `report.md`, `plan.md`, `explain.md` and any unfiled drafts: a later `--since-last` run starts from them. It deletes everything else: diffs, nearby, audit, execute, checklist, signals, callers, revert-check output, your probe files, and the git ref (unless another run of the PR is active). It also stops this PR's local app and removes its worktree. Those were inputs to the report, and a rerun rebuilds them. Once `finish` is done the run is frozen: later reviews read its folder and never change it.
5. **Final message.** Paste the whole of `report.md`. If the reviewer requested a benchmark, append the comparison separately in chat.
- Don't shorten it to the verdict.
- Don't replace it with a path.
- Don't add a summary that leaves the explanation out. Long sessions lose this easily, so check it before you finish.

End with one line giving the folder path, for the details. If the repository has no `.reviewkit/` folder, add one more line: `/review-init` drafts project notes that tailor future reviews to this repository.

Nobody cleans up by hand. The next review in this checkout removes the workspaces and recorded runs of PRs that have closed since (`reviewkit run start` does it), and leftover revert worktrees over an hour old are pruned the same way. `reviewkit cleanup` stays available for manual use (`--all`, `--dry-run`). If GitHub can't be reached, the script reports that cleanup was skipped and preserves the reviews. Git write failures stop cleanup instead of claiming success; use the environment's network/git escalation when needed, and never silently treat a failed cleanup as finished.
