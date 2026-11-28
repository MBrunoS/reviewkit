# Reading the Report (`report.md`)

> **Audience:** the reviewer, before acting on a report. It explains the verdict line, what each finding category asks of you, and every section the report can have.

**`report.md`** is the Markdown view of a review. While the review runs, a copy lives in `.review/pr-<N>/runs/<seq>/`. The agent relays the CLI’s fixed closeout as its last message; the full report is one command or click away.

A [QA mode](testing-a-change.md) run writes a QA report instead, with cases and results and no verdict line.

Use `reviewkit status` to find a finished review and `reviewkit report <run> --show` to print it, even after cleanup removes the run folder. `reviewkit report <run> --open` shows it as a web page instead ([below](#the-review-as-a-web-page)). The current renderer rebuilds the report from the database. Its output matches the original byte for byte within the same ReviewKit version and can change when the renderer changes. Older reports imported from disk are printed from their saved Markdown.

## The header

```
# Review: PR #42, Archive old projects from the dashboard
**0 blockers · 2 should fix · 1 test improvements · 0 follow-ups**: nothing blocks; **2 asks** before approving
Intent: clear · Plan: 11 cases (H: 4) · Tests: 3 verified by revert, 1 weak, 2 missing · Executed: 2 confirmed, 0 defect · Not run here: e2e 1
Removed behaviour: 1 not fully replaced
Skipped: nearby (turned off in your reviewkit settings)
Independent verification: 2 checked, 1 refuted
```

- **The verdict line** answers "can this merge?" at a glance. Its counts keep the plural even for one ("1 test improvements"), so a saved `report.md` re-renders byte for byte; closeout and the web page say "1 test improvement". With any Blocker it reads "recommend requesting changes"; with only Should fix items, "n asks before approving"; otherwise "no asks". It's advisory, never an approval or a rejection.
- **Looks ready for a quick approval** or **Needs a closer look** can appear immediately after the verdict on automatically routed Lite PR reviews. Enable the experiment with `"liteFastApproval": true` in your [user settings](configuration.md). The setting defaults to off and is captured at run start. Ready requires checked claims, no Blocker or Should fix, no removed behaviour or risk signal, and changed source lines linked to changed test assertions. Lite inspects the tests without running them. When a check fails or evidence is incomplete, the line gives the first reason and suggests `--standard` when deeper review can help. The line replaces Lite's optional escalation header while enabled. It remains advisory.
- **Intent** is how clear the PR's description and linked issue were. A vague intent gives a vague plan, and the report says so.
- **Plan, Tests, Executed and Not run here** count what was planned, what the PR's tests prove, what was probed on a running app, and what nothing here could run.
- **Removed behaviour** counts removed behaviour that nothing fully replaces. Each one is also a finding.
- **Independent verification** counts claims the verifier confirmed or refuted. A refuted claim stays visible under **Also noted** as disputed and is excluded from the verdict. When the verifier never ran, the line says `not run` and why: verification is off in settings, subagents are off, or no verifier result was recorded. It is left out when there were no claims to verify.
- **Stronger verification** appears when Ultra uses its optional verifier for all code findings. The header shows the checked count, total findings, verifier model, and refutations. A skipped batch lists why no model ran.
- **Second explainer** names the alternate model after the optional Ultra stage completes. Material disagreements appear as reviewer questions. They do not change finding counts or the verdict.
- **Ultra lenses** lists the focused security, data, or migration passes that completed. Any actionable result uses the ordinary findings sections and identifies its lens.
- **Excluded from verification** counts claims skipped because a producer was unknown or because the selected verifier was also a producer. When every configured model overlaps with the claim's producers, it counts under model overlap as well. Model overlap is only counted once a verifier was selected. Claims sent to the verifier without a decision remain active.
- **Skipped** lists stages that didn't run, and why. The line only appears when a stage was skipped. A stage skipped for the review budget says so, with the tokens used. At Standard, nearby is always skipped, and execute is skipped when the audit left no untested high-risk case. At Deep and Ultra, nearby is skipped when the plan, explanation and probes name no nearby lead.
- **Standard review** appears on every Standard report, after Skipped: the explanation covered removed behaviour, the stated claims and the diff signals rather than every hunk, and verification checked only Blockers demoted for want of proof. When something in the run calls for more, a **Deep suggested** line names it and suggests rerunning with `--deep`: a Blocker, removed behaviour not fully replaced, or a risk the planner, explainer or audit listed under `## Needs Deep`. A `## Needs Deep` that holds only a none-note, such as `(none — …)`, suggests nothing. The report writer adds its own line for a risk path routing missed.
- **Ran inline instead of in a subagent** names each stage whose spec said `subagent` but that the coordinator ran inline, with the reason it gave (`submit --inline-reason`).
- **Review budget** appears when the run's soft token budget was spent or the reviewer stopped optional work early: tokens used against the budget, and whether optional work stopped or continued.
- **Incomplete** lists required work that could not be done. The review isn't complete, and `review.json` says `coverage.complete: false`.
- **Not checked** lists what a stage left unchecked, with the stage and why: an investigation limit, the budget, a blocker, or a headless run. Findings proven before work stopped stay in the report.
- **N files excluded from the diffs** appears when the project's `exclude` or the reviewer's `--exclude` left changed files out of `source.diff` and `tests.diff`, with the patterns. No stage read their changes in a diff; `files.md` lists them ([Configuration](configuration.md#excluding-files)). A trivial report adds it to its one line.

## Finding categories

Every finding is in exactly one category. The category says what **you** do. Risk (H, M or L) only orders findings within a category.

| Category | Means | What you do |
| --- | --- | --- |
| **Blocker** | Proof that the change is wrong or unsafe: a failing scenario at `path:line`, a test result, or a probe | Request changes |
| **Should fix** | Not proven right, or a claim that isn't true ("verify X") | Ask before approving. The author may waive it with a reason |
| **Test improvement** | Tests exist and cover the risk, but could be stronger | The author's call; non-blocking |
| **Follow-up** | Real, but not this PR's job | File it separately; the agent offers its draft |

- A Blocker without proof is demoted to Should fix. Crying wolf is the fastest way to lose a reviewer's trust.
- Every Blocker and Should fix has four fields: **What happens**, **Evidence**, why it's in that category, and **Fix**. So it can be pasted into a PR comment as it is.
- Caps keep the report short: 5 Should fix, 3 Test improvements, 3 Follow-ups, and no cap on Blockers. A finding over its cap moves to **Also noted**; it's never dropped.

The full definitions: `skills/review-pr/categories.md`. Examples and caps: `skills/review-pr/finding-examples.md`.

## The sections

Blockers and Should fix items follow the verdict, any recommendations, and caveats such as incomplete work, unchecked items, unknown scope, or a headless review. The removed-behaviour count also appears above the findings when present. **Review coverage** appears whenever there are informational notes about the review, such as confirmed scope or stage outcomes.

| Section | Always? | What it holds |
| --- | --- | --- |
| What this PR does | yes | At most five bullets, in product terms |
| How it's built | yes | The change map: each logical change, linked to the code at the reviewed commit, and what explains it (an acceptance criterion, a decision) |
| Reading guide | every regular report, immediately after the verdict | Every changed file exactly once under Read closely, Skim or Safe to skip, with its opening location and evidence; the headline counts added + removed lines needing close attention. A file that takes lines away is Read closely until explain's Removed behaviour table accounts for each removal: a Replaced, Mechanical or Dropped on purpose row whose first (base) cell links the file at, or within two lines of, the removed lines. When every removal is covered, the file moves to Skim (or Safe to skip, for docs and generated files). A row with a gap or an unknown verdict that names the file anywhere keeps it Read closely |
| Failed manual checks | when any | Each manual check whose result is a fail, with its note, right after the reading guide. The verdict counts them ("**1 manual check failed**; no asks"), so a report never says "nothing blocks" over one (#158) |
| Blockers, Should fix, Test improvements, Follow-ups | when any | The findings |
| Mechanical changes | when the diff has a rename | Written by the renderer from `mechanical.md`: each rename with its count of places and files, renames that cross a boundary and why, the hunks that are not part of a rename, and old names still at the head with their locations. Lists are cut at 10 locations. Routing counted each rename as one change ([How it works](how-it-works.md#review-depth-and-budget)) |
| Verified | when any | What the PR's tests, the revert check or a probe proved |
| Checked by hand | after a hand-off | Your results, in words |
| Check manually | when any | Link to the durable checklist of manual, device and staging checks, with steps and expected results |
| Also noted | when any | Findings over their cap and disputed findings, one line each; then points not raised again because a PR review thread or a non-findings entry already settles them, with the thread's link or the entry's heading ([Already settled](finding-lifecycle.md#already-settled)) |

Code locations in "How it's built" and in findings are GitHub links pinned to the reviewed commit, so they still point at the right line after the PR changes.

## How the CLI renders the report

The coordinator records each finding with `reviewkit finding add <run> --json` and writes the explanatory prose to `report-prose.json` in the run workspace. The file has these fields.

| Field | Content |
| --- | --- |
| `summary` | Markdown bullets for What this PR does, followed by the How it's built table; the renderer sorts it by reading-guide priority |
| `header` | Optional intent, plan, tests and execution summary, plus the pending hand-off line when applicable |
| `liteChecks` | On an enabled automatic Lite PR run, the stage records claims, risk and removed-behaviour checks and links changed source ranges to changed test lines. The CLI uses this evidence and the pinned diff signals to set `verdict.fastApproval` in `review.json` and render the verdict line. |
| `focusReasons` | Optional reasons keyed by Read closely paths; these never assign the groups |
| `manualChecks` | Structured manual/device/staging checks with unique M-number ID, title, risk, kind, startingState, steps, expected and breakCondition (steps + expected, or a concrete notApplicable reason). The renderer writes checklist.md and links it under Check manually, even without app notes |
| `notes` | Optional Markdown sections for Verified and Checked by hand |
| `details` | Object keyed by finding ID. A Blocker or Should fix entry supplies `what`, `reason` and `fix`. Entries can also supply `title`, a follow-up `draft` link, `evidenceKind` (`claim`, `proof` or `red-green`), `sourceModels` for the models that raised the claim, `raisedAs: "Blocker"` on a Should fix demoted for want of proof (a Standard review verifies only these), `overrides` (`{"thread": "<link>"}` or `{"nonFinding": "<heading>"}`) on a finding raised again with new evidence over a settled point, `sourceStages` for the stages whose output raised the finding (`plan`, `audit`, `explain`, `nearby`, `execute` or `report`; a test gap is `plan` and `audit`), and `removedBehaviour`: the 1-based rows of `explain.md`'s "Removed behaviour" table whose gap (Fewer situations or Dropped, not explained) the finding covers |
| `settled` | Optional list of points not raised again, each `{"what": "…", "thread": "<link>"}` or `{"what": "…", "nonFinding": "<heading>"}`: the renderer lists them under Also noted. A thread must be one `comments.md` lists, and a heading one `non-findings.md` has |
| `usage` | Optional last line from `reviewkit status <run> --verbose --line` |
| `confirmedBy`, `models`, `provenance` | Optional structured attribution for the export |
| `humanResults` | The reviewer's observations as text. Finishing a headless draft requires this field and `confirmedBy`. The coordinator uses the observations when updating the findings and report prose. |
| `trivial` | For the trivial fast path, the single `Trivial: …` line instead of the regular report prose |

`reviewkit report <run>` renders the draft Markdown and writes [`review.json`](review-spec.md) from the same findings. Each structured render saves the review, including verifier decisions, and the inputs needed to reproduce the Markdown. Phase B updates the findings and prose, then reruns the renderer with `--final`. Finish checks that the saved inputs match the final artifacts. Both workspace copies survive trim. From v0.7, review.json carries all report content; the saved Markdown is exactly `reviewkit render review.json`, independent of the database. The CLI supplies the verdict, finding sections and counts, source links, skipped stages and removed-behaviour count.

`reviewkit report <run> --verification-input --host <claude|codex>` selects one independent model, from the models the run saved at start, and prints its candidates with their cited code and a fingerprint for the exact finding and reviewed commits. The run's `comments.md` and `non-findings.md` appear in `context` when available. Ordinary verification covers Should fix findings with claim evidence. With Ultra's `stages.strongVerifier` enabled, all finding categories and evidence kinds are eligible. A code finding needs known originating models that differ from the pinned `verifyUltra` model. The workspace scope-drift warning is computed directly from changed paths. The coordinator writes the verifier's model and decisions to `verification.json` before rendering. Draft and final rendering apply each saved decision while its matching finding remains eligible. Changing the finding the verifier saw, including its `what`, rule, evidence, location, category, risk or producers, drops the decision. The renderer says how many saved decisions it ignored. Each decision and reason survives in `review.json`.

## How the report is checked

The renderer applies the same checks as `reviewkit check report <run>`. Fix the prose or findings and rerender if a check fails. The check fails when:
- the Lite fast-approval line disagrees with the stored signals, findings or checks;
- the verdict line, "What this PR does" or "How it's built" is missing, or template placeholders are left;
- a code location isn't a GitHub link pinned to a commit, with the matching `path:line` as its label;
- a Blocker or Should fix is missing one of its four fields;
- the report points at a file the review deletes, or at a plan case ID. The report copies unchecked work and `## Needs Deep` lines from earlier stages as written, so those are checked where they're written: `evidence add` refuses such an unchecked item, and a stage can't be marked done with such a Needs Deep line. If an older run still has one, the refusal names it;
- the removed-behaviour count disagrees with what the explainer found, or there are gaps but no Blocker or Should fix;
- a `settled` entry or an `overrides` names a review thread `comments.md` doesn't list, or a heading `non-findings.md` doesn't have (the renderer checks this; `check report` reads only the Markdown);
- with `--final`, the hand-off is still pending.

A report can't be confused with another head's. It lives in its own run's folder, and a run has one head, so a rerun for new commits writes a new report next to the old one instead of over it.

It checks the shape, not whether the evidence is convincing. That part is still your call.

## After the review

- **Issue drafts** for Follow-ups are offered one at a time. Each is filed only on your yes to the issue `reviewkit issue <run> <draft>` shows; declined drafts stay next to the report.
- **`--post`** offers to post the report as a PR comment, after showing it to you. When an earlier review of the PR raised findings this one no longer does, the comment ends with them, under **Resolved since run …** ([finding-lifecycle.md](finding-lifecycle.md#posting-to-the-pr)). Later, `reviewkit post <run>` (or `P` in the TUI) shows the same comment, `reviewkit post <run> <finding-id>…` (or `p`) chosen findings, and only `--confirm` with the token the preview printed posts that exact text, once.
- **What it cost** goes on the report's last line, `Usage: …`: how the review compares with your usual one at the same level, whether the PR was big enough to explain the cost, and the stages that read the most. It's never posted to the PR. See "What a review costs" below.

  ```
  Usage: 1.1× your usual Deep review here (~5.86M tokens read) · a big PR (308 KB of diff, 4× the usual size here), so it took more tokens · heaviest: explain 38%, audit 27%, plan 18%. Token counts are estimates, and they count cached re-reads at full size, though those cost much less.
  ```

  The first review at a level has nothing to compare with, so it says it sets the baseline.
- **Manual checks you did later** are recorded with `reviewkit manual <run> <check> --result pass|fail|skip [--note <text>]`, or `m` on the TUI's Manual checks tab, on a delivered run or a finished one. `reviewkit manual <run>` lists each check with its result now and where it comes from: the report, `checklist.md`, or a recorded result with who recorded it (the TUI, the CLI or an agent's session). A recorded result is kept only in the state database: the run's `review.json`, `report.md` and `checklist.md` stay as they were, and a finished run stays finished. A delivered run's `run finish` writes the results into its final report, so the stored review doesn't call a check pending that finish counted as done. The newer result wins: one recorded after `checklist.md` last changed that check stands, and editing that check's result in `checklist.md` afterwards wins over it. A fail needs a note, what you saw. No result keeps a run open (#158). A recorded fail stays a result, not a finding: the report lists it under Failed manual checks, the verdict counts it (never "nothing blocks" over it), and the next incremental review carries it into its own checks. Only when finish runs in your agent (a pending hand-off) does the finish skill turn supplied fails, from the chat or recorded, into findings.
- **The workspace is trimmed** to `report.md`, `review.json` and any unfiled drafts. The next review in the repository removes the workspaces of PRs that have closed.

## The review in a terminal

`reviewkit ui [<run|pr>]`, or plain `reviewkit` in a terminal, shows the same review full screen: the verdict first, then the findings by category, the reading guide and, for a QA run, the hand-off. Keys file or dismiss a finding as `reviewkit finding file|dismiss` do, and `c`/`C` copy one finding or all of them as Markdown. It reads `review.json` as the state database keeps it, never `report.md`. See [tui.md](tui.md).

## The review as a web page

`report.md` is long. `reviewkit report <run|pr> --html` writes the same review as one self-contained HTML page, and `--open` opens it. `--open` and `--out <file>` each imply `--html`, so `reviewkit report 42 --out pr42.html` writes the page too. The page can't be combined with `--show`, `--final` or `--verification-input`. With a PR number it takes the PR's newest finished run (or, before any finished, the newest run that has a `review.json`).

```sh
reviewkit report 42 --open                  # the newest finished review of PR 42, opened in the browser
reviewkit report 42-3 --html                # that run's page; prints the path
reviewkit report 42-3 --out pr42.html      # --out alone writes the page there
```

The page is built from `review.json` and the run's metadata in the state database only, so it says what `report.md`, `closeout` and the adapters say. It needs a complete review, v0.7 or later ([review-spec.md](review-spec.md)); for an older one, `reviewkit report <run> --show` prints its saved report. `review.json` is checked against the run as `closeout` checks it, but `report.md` isn't read: the page works after `report.md` is edited or removed.
- **Header:** the target with its base and head, the level and purpose, the verdict line, how the level was chosen (routing's reason, or the flag that overrode it), and the cost: the saved usage record's tokens by category and the run's budget. A QA run carries the "Not a code review" banner and its outcome line instead of a verdict.
- **Findings** (code reviews): grouped by category and sorted by risk, collapsed to their titles. Each expands to what happens, the evidence, why, the fix, any verification and its source: a GitHub link pinned to the reviewed commit, or a `path:line` when GitHub doesn't have the head (as in the Markdown). Filter by category, file and status: the lifecycle status (new, still there) and the reviewer's decision (filed, dismissed) from [finding-lifecycle.md](finding-lifecycle.md), or disputed.
- **Reading guide** (code reviews): files by group with their evidence and a changed-lines bar, all bars on one scale.
- **Plan and probes** (QA runs): each case with how it was tried and what happened.
- **Check manually / Hand-off checklist:** each manual check with a checkbox per step. Ticks are kept in the browser's `localStorage` only: never sent anywhere, and never written back to `review.json` or `checklist.md`. Record results in `checklist.md` as before.
- **Coverage and stages**, collapsed: whether required work was done, what was not checked, skipped stages and their reasons, every stage's state, the revert check's verdicts (while `revert-check.json` is still in the workspace) and the coverage notes.

The page follows the same rules as [the analytics page](analytics-page.md): the data is embedded as JSON and drawn by inline JavaScript and CSS, a `Content-Security-Policy` blocks every request, and it follows the system's light or dark setting. Every text from the review is escaped. A link is made only to an `http(s)` address: source locations and the pull request on the review's GitHub host, `http(s)` links in the report's own lines, and review threads on that same host. Any other address, such as a `javascript:` one, is shown as text. Links open only when you click them.

By default it goes to the per-user data folder, `<data folder>/reports/review-<repository>-<hash>-<run>.html`, where `<hash>` is a short hash of the repository key that keeps keys like `a/b` and `a-b` apart, beside the analytics page, which then links each run to its page. As with the analytics page, a path inside the checkout that git doesn't ignore is refused, and a headless review can't write one.

## What a review costs

`reviewkit status <run> --verbose` shows the run's stages, then what it used, per stage, host and model. `reviewkit status <N> --verbose` takes the PR's newest run.

```
stage    agent   model             calls  input  uncached  cache write  cache read  output
setup    claude  claude-opus-5-5       2    95k       10k          1k         84k     400
plan     claude  claude-opus-5-5       2   160k        8k          2k        150k     400
explain  claude  claude-sonnet-5-5     3   115k       10k          5k        100k     600
…
```

- **Read from the agent's own logs.** ReviewKit reads Claude Code and Codex session logs. The interactive closeout uses `usage --record` to save the breakdown for the footer. A comparison collects on demand when a usable record is missing. Saved records survive missing or partial live logs.
- **What counts.** Everything from the prompt that started the latest `reviewkit run start <N>` (`reviewkit context <N>` in logs from before review runs; for a commit, range or uncommitted review, the `run start --commit`, `--range` or `--uncommitted` call that printed the run's ID): the main session, its subagents, and a later `/review-pr <N> --finish` session with its own subagents, counted from the `--finish` prompt. Another chat that only mentions the PR, such as one running `reviewkit status <N> --verbose`, isn't counted. The count ends with the reply that delivers the final report, after `reviewkit cleanup --trim <run>`, so later work in the same chat isn't counted. A review of another PR in the same session also ends it.
- **Input** is everything the model read, including uncached input, cache writes and cache reads.
- **Server tools count too.** A Claude server tool's own model call inside a reply, such as the advisor's, is a row of its own (`claude advisor`, with the advisor's model) under the reply's stage. Headless Claude runs turn the advisor off (`CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`), since the user's `advisorModel` setting would otherwise come along with their settings.
- **Stages are approximate.** A call counts toward the stage whose instructions the agent last opened. Work before the first stage, such as fetching the PR, is `setup`.
- `--line` prints the report's footer line. `--json` prints the measurements and collection status. Usage exits with status 1 when no measurements are available.

The footer compares token use with past reviews at the same level. For two specific runs or an optional API-equivalent estimate, see [Compare review runs](review-comparison.md).

## How attention is assigned

The CLI captures changed paths, line counts, path classes and risk paths at run start. The renderer combines those facts with recorded findings, mechanical rename evidence, unresolved high-risk/unexplained sections and unchecked work. Any finding, risk path, removal or unresolved signal wins over skip evidence. A mechanical rename is skippable only with no residual hunk, boundary, failed old-name search or remaining old name; docs/generated files cite the run's path classification. Other files default to Skim. A passing or revert-detecting test alone does not prove every change in a source file safe.

The saved report record retains the guide after trim. `check report` compares the generated section against it, rejecting missing/duplicate paths, changed groups or missing skip evidence. Older saved reports retain their original layout. The v0.7 public export carries the full reading guide, report prose, changes and manual results ([contract](review-spec.md#complete-review-content-v07)).
