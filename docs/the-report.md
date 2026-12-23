# The Report and Its Findings

How to read a review, and what happens to a finding after you do. The report is `report.md`, kept in `.review/pr-<N>/runs/<seq>/`; `reviewkit report <run> --show` prints it even after cleanup, and `reviewkit ui <run>` browses it ([the TUI](tui.md)). A [QA](running-the-app.md#qa-mode) run writes a QA report instead: cases and results, no verdict.

## The header

```
# Review: PR #42, Archive old projects from the dashboard
**0 blockers · 2 should fix · 1 test improvements · 0 follow-ups**: nothing blocks; **2 asks** before approving
Intent: clear · Plan: 11 cases (H: 4) · Tests: 3 verified by revert, 1 weak, 2 missing · Executed: 2 confirmed, 0 defect · Not run here: e2e 1
Removed behaviour: 1 not fully replaced
Skipped: nearby (turned off in your reviewkit settings)
Independent verification: 2 checked, 1 refuted
```

- **Verdict line:** any Blocker reads "recommend requesting changes"; only Should fix items, "n asks before approving"; otherwise "no asks". It is advisory, never an approval. (Counts keep the plural, "1 test improvements", so a saved report re-renders byte for byte.)
- **Looks ready for a quick approval / Needs a closer look:** on automatically routed Lite PR reviews with `"liteFastApproval": true` in your settings (off by default).
- **Plan, Tests, Executed, Not run here:** what was planned, what the PR's tests prove, what was probed on the running app, and what nothing here could run.
- **Removed behaviour:** removed behaviour nothing fully replaces. Each is also a finding.
- **Independent verification:** claims the verifier confirmed or refuted. A refuted claim moves to **Also noted** and leaves the verdict.
- **Skipped, Review budget, Incomplete, Not checked:** stages that didn't run, tokens against the budget, required work not done (`coverage.complete: false` in `review.json`), and what a limit or blocker left unchecked, with why. Findings proven before work stopped stay.
- **Standard review / Deep suggested:** Standard covers removed behaviour, stated claims and diff signals, not every hunk. Deep is suggested after a Blocker, unreplaced removed behaviour, or a risk listed under `## Needs Deep`.

## Finding categories

Every finding is in exactly one category, and the category says what **you** do. Risk (H, M, L) only orders findings within a category.

| Category | Means | What you do |
| --- | --- | --- |
| **Blocker** | Proof the change is wrong or unsafe: a failing scenario at `path:line`, a test result, or a probe | Request changes |
| **Should fix** | Not proven right, or a claim that isn't true ("verify X") | Ask before approving; the author may waive it with a reason |
| **Test improvement** | Tests cover the risk but could be stronger | The author's call |
| **Follow-up** | Real, but not this PR's job | File it separately; a draft is offered |

A Blocker without proof is demoted to Should fix. Caps: 5 Should fix, 3 Test improvements, 3 Follow-ups, no cap on Blockers; overflow goes to **Also noted**, never dropped.

Wherever a finding is shown, copied or posted (the TUI, `c`, `reviewkit post`, `export --inline-review`, `--sarif`) it reads: its category and risk ("Should fix · high risk"), its title, then **What** is wrong, **Why** it matters, **Where** (`path:line`), **Fix**, and **Evidence** last. `report.md` keeps the older order (What happens, Evidence, Why, Fix) so a saved report stays exactly what its `review.json` renders to. Definitions: `skills/review-pr/categories.md`.

## The sections

**What this PR does** (up to five bullets) and **How it's built** (each logical change, linked to code) come first, then the **Reading guide**: every changed file once under Read closely, Skim or Safe to skip, with evidence. A file that removes lines stays Read closely until the explainer accounts for each removal. Then, when any: failed manual checks (the verdict counts them), the findings, **Mechanical changes** (renames), **Verified** (what the tests, revert check or a probe proved), **Checked by hand** (your results), **Check manually** (link to `checklist.md`) and **Also noted** (over-cap and disputed findings, and points a review thread or non-findings entry already settles). Code links are pinned to the reviewed commit. `reviewkit check report <run>` checks the report's shape, not whether the evidence convinces you.

## After the review

- **Finish** it (`f`): the final report records finding statuses and usage. The workspace is trimmed to `report.md`, `review.json` and unfiled drafts.
- **Issue drafts** for Follow-ups: `reviewkit issue <run> <draft>` shows one and files it only on your yes.
- **Manual checks:** the Test step in the TUI, or `reviewkit manual <run> <check> --result pass|fail|skip [--note <text>]` (a fail needs a note). A fail is a result, not a finding: the verdict counts it and the next incremental review carries it forward.
- **Cost** is the report's last line, never posted, such as `Usage: 1.1× your usual Deep review here (~5.86M tokens read) · heaviest: explain 38%, audit 27%`. `reviewkit status <run> --verbose` shows tokens per stage ([Measuring](measuring.md)).

### Posting

`reviewkit post <run>` (in the TUI, the Send step) prints the PR comment it would post and a token; `--confirm <token>` posts exactly that text, once. `reviewkit post <run> <finding-id>…` (in the TUI, `p` queues one for Send) posts chosen findings. `--body-file <file>` posts your own text instead (the TUI's `e` writes it), and `--event approve` or `--event request-changes` submits a GitHub review with it rather than a plain comment (the verdict is part of the token). The comment is the report without its `Usage:` line, plus **Resolved since run …** (earlier findings this run no longer raises). The token hashes the text, so any change (a new result, a decision) invalidates it, and a used token is refused. Posting records the findings as filed. `reviewkit issue <run> <draft> --confirm <token>` files a draft the same way. Nothing reaches GitHub without that token.

## What happens to a finding

A code finding is identified by its rule, path and whitespace-normalized quote, so it keeps its identity when lines move (changing the quote, path or rule makes a new one). Incremental reviews and `reviewkit compare` use the same matcher.

| Status | Recorded when |
| --- | --- |
| **new** / **still there** | A finishing run raises a finding no earlier run of the PR raised / one it did |
| **resolved** | A finishing run at a new head no longer raises an open finding |
| **filed** | You filed it as an issue or posted it |
| **dismissed** | You rejected it, with a kind (below) |

You decide once the report is done (or later), in the TUI (`d`, `f`, `p`, `u` undoes) or with `reviewkit finding dismiss <run> <id> --kind <kind> [--reason <text>]`, `finding file <run> <id>…`, and `finding reopen <run> <id>…` to undo (an earlier run's decision on the same finding comes back into force). `reviewkit finding status <run|pr>` lists them, merged across a PR's runs. A newer decision replaces the older one. Each is logged with where it came from (the TUI, the CLI or an agent), as a label, not authentication.

| Dismissal kind | Means | `--reason` |
| --- | --- | --- |
| `contradicted` | The code shows it's handled | Required: cite the code as `path:line` |
| `decided` | Decided outside the code (a design doc, an issue, a team call) | Required: a link or short note |
| `not-worth-it` | Valid, but not worth acting on | Optional |

A dismissed finding isn't raised again without new evidence, such as the cited code changing.

**Already settled.** The report stage and the verifier also read `comments.md` (the PR's review threads, fetched at `run start`) and a copy of `.reviewkit/org/non-findings.md`. A finding a thread or a non-findings entry already covers isn't raised again without new evidence; it's listed under **Also noted** with the link or heading. When the same point is dismissed as `contradicted` or `decided` on two or more PRs, ReviewKit suggests a ready-to-paste non-findings entry (after the dismiss, and in `reviewkit status --verbose`). It never writes the file.
