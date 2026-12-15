# Reading the Report (`report.md`)

How to read a review: the verdict line, what each finding category asks of you, and the report's sections.

`report.md` is the Markdown view of a review, kept in `.review/pr-<N>/runs/<seq>/` while the run is open. The agent ends with a short closeout; the full report is one command away:

- `reviewkit status` finds a finished review.
- `reviewkit report <run> --show` prints it, even after cleanup removed the run folder.
- `reviewkit ui <run>` browses it full screen ([below](#the-review-in-a-terminal)).

A [QA mode](testing-a-change.md) run writes a QA report instead: cases and results, no verdict line.

## The header

```
# Review: PR #42, Archive old projects from the dashboard
**0 blockers · 2 should fix · 1 test improvements · 0 follow-ups**: nothing blocks; **2 asks** before approving
Intent: clear · Plan: 11 cases (H: 4) · Tests: 3 verified by revert, 1 weak, 2 missing · Executed: 2 confirmed, 0 defect · Not run here: e2e 1
Removed behaviour: 1 not fully replaced
Skipped: nearby (turned off in your reviewkit settings)
Independent verification: 2 checked, 1 refuted
```

- **Verdict line**: "can this merge?" at a glance. Any Blocker reads "recommend requesting changes"; only Should fix items, "n asks before approving"; otherwise "no asks". It is advisory, never an approval or rejection. (Counts keep the plural, "1 test improvements", so a saved report re-renders byte for byte.)
- **Looks ready for a quick approval** / **Needs a closer look**: on automatically routed Lite PR reviews with `"liteFastApproval": true` in your [user settings](configuration.md) (off by default). Ready needs checked claims, no Blocker or Should fix, no removed behaviour or risk signal, and changed source lines linked to changed test assertions. Otherwise it gives the first reason and may suggest `--standard`. Advisory.
- **Intent**: how clear the PR description and linked issue were. A vague intent gives a vague plan.
- **Plan, Tests, Executed, Not run here**: what was planned, what the PR's tests prove, what was probed on a running app, and what nothing here could run.
- **Removed behaviour**: removed behaviour nothing fully replaces. Each is also a finding.
- **Independent verification**: claims the verifier confirmed or refuted. A refuted claim moves to **Also noted** as disputed and leaves the verdict. `not run` says why (verification or subagents off, or no result recorded).
- **Excluded from verification**: claims skipped because the producer was unknown or the selected verifier also produced it.
- **Skipped**: stages that didn't run, and why (including the review budget). At Standard, nearby is always skipped and execute is skipped when no untested high-risk case is left.
- **Standard review** / **Deep suggested**: Standard covers removed behaviour, stated claims and diff signals, not every hunk. Deep is suggested, with `--deep`, after a Blocker, unreplaced removed behaviour, or a risk a stage listed under `## Needs Deep`.
- **Ran inline instead of in a subagent**: stages the coordinator ran inline, with its reason.
- **Review budget**: tokens used against the soft budget, and whether optional work stopped.
- **Incomplete**: required work not done. `review.json` says `coverage.complete: false`.
- **Not checked**: what a stage left unchecked, and why. Findings proven before work stopped stay.
- **N files excluded from the diffs**: files left out by the project's `exclude` or `--exclude` ([Configuration](configuration.md#excluding-files)). No stage read their changes.

## Finding categories

Every finding is in exactly one category, and the category says what **you** do. Risk (H, M, L) only orders findings within a category.

| Category | Means | What you do |
| --- | --- | --- |
| **Blocker** | Proof the change is wrong or unsafe: a failing scenario at `path:line`, a test result, or a probe | Request changes |
| **Should fix** | Not proven right, or a claim that isn't true ("verify X") | Ask before approving. The author may waive it with a reason |
| **Test improvement** | Tests cover the risk but could be stronger | The author's call; non-blocking |
| **Follow-up** | Real, but not this PR's job | File it separately; the agent offers a draft |

- A Blocker without proof is demoted to Should fix.
- Every Blocker and Should fix has **What happens**, **Evidence**, why it's in that category, and **Fix**, so it can be pasted into a PR comment. Each is one or two plain sentences and none repeats another.
- Outside report.md, a finding reads in this order: its category and risk ("Should fix · high risk"), its title, then **What** is wrong, **Why** it matters, **Where** (`path:line` or `path:start-end`), **Fix**, and **Evidence** last. That's how the TUI shows it, what `c`/`C` copy, what `reviewkit post <run> <finding-id>…` (`p`) posts, and what `export --inline-review` and `--sarif` write. A copy or post never says which run raised it. report.md keeps its own order, What happens, Evidence, Why, Fix: a saved report.md must stay exactly what its review.json renders to, so older reviews still check and post.
- Caps: 5 Should fix, 3 Test improvements, 3 Follow-ups, no cap on Blockers. Overflow goes to **Also noted**, never dropped.

Definitions: `skills/review-pr/categories.md`. Examples: `skills/review-pr/finding-examples.md`.

## The sections

| Section | When | What it holds |
| --- | --- | --- |
| What this PR does | always | Up to five bullets, in product terms |
| How it's built | always | Each logical change, linked to the code, and what explains it (an acceptance criterion, a decision) |
| Reading guide | every regular report | Every changed file once, under Read closely, Skim or Safe to skip, with evidence. A file that removes lines stays Read closely until the explainer accounts for each removal |
| Failed manual checks | when any | Each failed manual check with its note. The verdict counts them, so it never says "nothing blocks" over one |
| Blockers, Should fix, Test improvements, Follow-ups | when any | The findings |
| Mechanical changes | when the diff has a rename | Each rename with its places, renames crossing a boundary, hunks that aren't part of a rename, old names still present |
| Verified | when any | What the PR's tests, the revert check or a probe proved |
| Checked by hand | after a hand-off | Your results, in words |
| Check manually | when any | Link to the manual, device and staging checklist (`checklist.md`) |
| Also noted | when any | Over-cap and disputed findings, one line each; then points not raised again because a review thread or non-findings entry settles them ([Already settled](finding-lifecycle.md#already-settled)) |

**Review coverage** appears when there are notes about the review itself, such as confirmed scope. Code links are pinned to the reviewed commit, so they stay correct after the PR changes.

`reviewkit check report <run>` checks the report's shape (verdict and summary present, pinned links, four fields per Blocker and Should fix, removed-behaviour count matching the explainer). It doesn't judge whether the evidence is convincing; that is your call. A rerun for new commits writes a new report next to the old one.

## After the review

- **Issue drafts** for Follow-ups are offered one at a time. `reviewkit issue <run> <draft>` shows one; it is filed only on your yes. Declined drafts stay next to the report.
- **Posting.** `--post` at start offers to post the report as a PR comment. Later, `reviewkit post <run>` (or `P` in the TUI) shows the comment, `reviewkit post <run> <finding-id>…` (or `p`) chosen findings, and only `--confirm <token>` posts that exact text. Findings an earlier review raised and this one doesn't are listed under **Resolved since run …** ([Posting to the PR](finding-lifecycle.md#posting-to-the-pr)).
- **Cost** is the report's last line, never posted:

  ```
  Usage: 1.1× your usual Deep review here (~5.86M tokens read) · a big PR (308 KB of diff, 4× the usual size here), so it took more tokens · heaviest: explain 38%, audit 27%, plan 18%.
  ```

  The first review at a level sets the baseline. See [What a review costs](#what-a-review-costs).
- **Manual checks done later**: `reviewkit manual <run> <check> --result pass|fail|skip [--note <text>]`, or `m` on the TUI's Manual checks tab. `reviewkit manual <run>` lists each check's current result and who recorded it. A fail needs a note. Results live in the state database; a delivered run's `run finish` writes them into its final report. A fail is a result, not a finding: the verdict counts it and the next incremental review carries it forward.
- **The workspace is trimmed** to `report.md`, `review.json` and unfiled drafts. The next review in the repository removes workspaces of closed PRs.

## The review in a terminal

`reviewkit ui [<run|pr>]`, or plain `reviewkit`, shows the review full screen: verdict, summary (what the PR does and how it's built), findings by category, reading guide and, for QA, the hand-off. Keys file or dismiss findings; `c`/`C` copy one or all as Markdown. See [tui.md](tui.md). To use a review elsewhere, read, `render` or `export` its `review.json` ([measuring.md](measuring.md#the-integration-surface)).

## What a review costs

`reviewkit status <run> --verbose` (or `<N>` for the PR's newest run) shows the stages and token use per stage, host and model:

```
stage    agent   model             calls  input  uncached  cache write  cache read  output
setup    claude  claude-opus-5-5       2    95k       10k          1k         84k     400
plan     claude  claude-opus-5-5       2   160k        8k          2k        150k     400
explain  claude  claude-sonnet-5-5     3   115k       10k          5k        100k     600
…
```

- Read from Claude Code and Codex session logs, and saved when the run finishes.
- Counts the session from the prompt that ran `reviewkit run start` up to the reply that delivers the final report, with its subagents. Other chats about the PR don't count.
- **Input** is everything the model read: uncached, cache writes and cache reads. Cached re-reads cost much less than they count.
- Server-tool calls (such as the advisor) get their own row. Stages are approximate: a call counts toward the stage whose instructions were last opened; work before the first stage is `setup`.
- `--line` prints the footer line, `--json` the measurements. Exit status 1 means no measurements.

To compare two runs or estimate API cost, see [Compare review runs](measuring.md#compare-review-runs).

## For maintainers

The coordinator records findings with `reviewkit finding add <run> --json` and writes prose to `report-prose.json`; `reviewkit report <run>` renders `report.md` and [`review.json`](review-spec.md) from both, and `--final` reruns it at finish. The fields are listed in `skills/review-report/SKILL.md`. Since v0.7 the saved Markdown is exactly `reviewkit render review.json`. The verifier's input comes from `reviewkit report <run> --verification-input --host <claude|codex>`; a saved decision is dropped if its finding changes. See [architecture.md](architecture.md).

### How attention is assigned

The reading guide is built from facts captured at run start (changed paths, line counts, path classes, risk paths) plus findings, rename evidence and unchecked work. Any finding, risk path, removal or unresolved signal beats skip evidence. A rename is skippable only when nothing else changed in the hunk; docs and generated files cite the path classification; other files default to Skim. A passing test alone doesn't make a source file safe to skip. Code: `scripts/review/reading-guide.ts`.
