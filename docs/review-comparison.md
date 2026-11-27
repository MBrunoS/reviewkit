# Compare review runs

> **Audience:** reviewers measuring ReviewKit use and judging whether a workflow change is worth keeping.

Use `reviewkit status` to find run IDs in the current repository.

```sh
reviewkit compare 42-1 42-2
reviewkit compare 42-1 42-2 --json
```

The comparison reads SQLite. It includes finished reviews and completed drafts, including published headless Phase A drafts. It shows the PR and revisions, full or incremental scope and its baseline, review level, mode, phase, ReviewKit version, and recorded settings and models. Differences in these fields can affect the result. For a controlled comparison, pin the same PR, base and head, and change one setting at a time. Settings are captured at run start. Stage model IDs and observed usage can show changes made during a run. Machine load, host settings outside ReviewKit, and reviewer experience can still vary.

To measure Ultra's second explainer, compare full Deep and Ultra reviews of the same revision with `stages.secondExplain` enabled and the other Ultra additions off. Keep the host and model settings fixed. Check that the two explanation stages used distinct models, record the extra usage and elapsed time, and inspect the reports for disagreements that helped the reviewer verify behavior. Finding counts alone miss those disagreements because they are reviewer notes.

## Usage and timing

`reviewkit status <run> --verbose --record` saves calls and uncached input, cache writes, cache reads, and output by stage, host and model. The interactive finish workflow runs this command for the report footer. A comparison collects usage on demand when there is no usable record or the saved record predates closeout. Usage collected during closeout stays valid when finish is retried. If a refresh would lose measurements, the comparison keeps the saved counts and identifies records collected before closeout. Comparisons of drafts do not train depth estimates. Re-run `status <run> --verbose --record` to capture late entries. A record survives workspace trim and deletion of host logs. Missing usage and attribution gaps are shown explicitly. The collector can only see the logs the host exposes. Stage attribution is approximate, and a closeout record can miss its last calls. Older runs may lack a saved breakdown or settings. The whole-review estimate continues to use full runs only. Per-stage estimates keep full and incremental runs apart, so an incremental run is estimated from past incremental runs.

The automated timing is the union of recorded intervals for plan through report. Concurrent time is the part of that union with two or more stages active. Idle gaps, handoff, and finish are outside the automated figure. Handoff and finish each have a separate elapsed time because their stages can include human interaction. The gap before finish measures from handoff completion, or from report completion when no handoff ran. Stage timers measure elapsed wall time from the last attempt's begin to its end; every attempt is kept as well (below). Active human effort needs separate measurement.

## Where the time goes

Since #152 a run also records **spans**: one start and end time each, in `run_timings` (`scripts/review/timings.ts`). They cover what the stage timers can't see:

| Span | From, to |
| --- | --- |
| `setup` | `run start`, from its arguments to the run's activation. Its steps: `args` (the arguments, inferring the target, opening the database), `target` (resolving it), `housekeeping` (the sweep, and listing open PRs when due), `fetch` (a PR's head), `baseline`, `diff`, `routing`, `estimate`, `context` (what the PR says, through GraphQL, and the Lite run it escalates) and `workspace` (written and installed). A step that ran in parts is one step: its `elapsedMs` is the parts' time summed, and its `startedAt` and `endedAt` the first part's start and the last part's end. A headless start's setup, which has no `args` step, counts from the launcher's call |
| `stage` | One stage attempt, `begin` to `done`, `fail`, `skip` or an interruption, with its attempt id and outcome. A retry adds a span; the failed attempt's time stays. A stage taken over with `work --adopt` keeps its span under the new attempt id |
| `script/render`, `script/checks` | `submit`'s own work inside a stage: rendering the report, and checking the output (`check report`, `check review`, hashes) before marking it done |
| `script/usage` | Reading the host logs for usage: at the budget checkpoint, between stages, so under no stage; and at closeout, under `finish` |
| `revert-check` | The revert check, once it holds its lock, to its exit, with its outcome (`not applicable`, `failed`, `interrupted`, or none when it finished). Its steps are its passes: `install`, `head` and `reverted`. A check that only reuses a saved result records nothing |
| `mutation` | Ultra's mutation check, inside the revert check |
| `prepare` | `reviewkit prepare`, with its `install` step |
| `session` | A headless session, launch to exit, with the stages it runs (none when one session runs all of Phase A). Its `launch` step is the launcher's own part, up to the agent's spawn; `firstWorkMs` is from the launch to the first attempt of one of its stages, or of any stage for a session that names none |

Script work recorded under a stage is part of that stage's time, so it isn't added to the stage times again; the budget checkpoint's reads run between stages and belong to none. A run's `scriptMs` is all of it. Run start's spans wait in memory until the run is activated, and are written with it: a start that fails or loses its reservation writes none. Recording never refuses or fails the work it times. Runs from before #152 have no spans, and their setup and script times read as unknown.

```sh
reviewkit status 42-1          # a "time:" line under the stages
reviewkit status 42-1 --json   # timings: setup with its steps, revertCheck, mutation, prepare, attempts, scripts, sessions
```

`compare` prints setup and script time under the automated time, and its JSON has `timings` for each run. In the stats export, `timing` has `setupMs` and `scriptMs`, each run has `timings`, and each stage `attempts`, `attemptsMs` and `scriptMs` ([stats-export.md](stats-export.md)).

## Estimate against actual

`run start` stores its estimate with the run: the basis (per-stage history, or the whole-review fallback and the stages that had no history), the token categories, each stage's estimate and sample count, the stages skipped from the start, and any API-equivalent amount with its rates. `reviewkit status <run> --verbose` and `reviewkit compare` show it next to what the run used, in total, by token category and by stage. Stages the run did that weren't estimated, such as one turned on after a budget decision, show as not estimated. `status <run> --verbose --json` and `compare --json` include the stored record as `estimate`. Runs started before this was stored have no estimate.

## Finding changes

Code findings are matched by rule, path and whitespace-normalized quote, the same fingerprint incremental reviews use to keep finding IDs and the [finding lifecycle](finding-lifecycle.md) uses to follow findings. Findings without a path are matched by rule and normalized evidence text. Where possible, line ranges distinguish repeated quotes. Edits to code, wording, or the rule can change the match, so inspect added and removed findings for equivalent observations. The comparison shows matched changes such as a different category, risk or verification outcome. Older Markdown-only reviews have no structured findings to compare. Counts describe the output. Judge each finding's technical correctness and value separately.

## Findings per token by stage

This is the metric for deciding what each review level keeps. Keep a stage at a level when it keeps finding things reviewers act on for what it costs. A stage that uses tokens and raises few accepted findings is a candidate to cut at that level. Measure first: compare levels and stages over many recorded runs, then change the workflow and compare again on the same PR revisions.

```sh
reviewkit status --verbose      # the table per level, after the finding outcomes
reviewkit status --json          # stageYield
reviewkit status --open         # tokens, findings and outcomes per stage on the analytics page
```

For each level, and for each stage within it, `status --verbose` reports:

| Measure | Meaning |
| --- | --- |
| Input tokens | Uncached input, cache writes and cache reads that `reviewkit status --verbose` attributed to the stage |
| Findings | Findings the stage raised for the first time in the PR: lifecycle status **new**. A finding raised again by a later run is not counted again |
| Accepted | Filed, or resolved by a later head (fixed), and not dismissed. Filed and resolved are also counted separately |
| Dismissed, open | The reviewer dismissed it, or nothing has happened to it yet |
| Confirmed, disputed | The verifier's outcome in the run that raised it |
| Accepted per 1k input tokens | Accepted findings divided by the stage's input tokens in thousands |
| Unique, unique accepted | Findings whose only recorded stage is this one, and how many of those were accepted: what the stage adds that no other stage raised. In the level's total, findings with exactly one stage. Never counted under `unattributed` |
| Blockers, should fix | Findings in those categories. A finding withdrawn at finish has no category and counts in neither |
| Time | The stage's wall time (`started_at` to `ended_at`, its last attempt) summed over the measured runs that recorded it. In the total, every stage's, so stages that ran at the same time count twice |
| Time over attempts | Added with #152 (`timeMs`): the stage's time over every attempt, failed ones included, where the run recorded attempts, else its last attempt's; on the setup row, run start's time (also `setupMs`, on that row and the total). This is the time to read next to the tokens, which cover every attempt too; the analytics page shows it |
| Script time | The script work recorded under the stage (`script/render`, `script/checks`, and closeout's `script/usage` under finish) summed over the runs that recorded it. In the total, all script work, including the budget checkpoint's usage reads between stages |
| Skipped | How often the stage was skipped, by kind of reason: `on-demand` (Standard's execute when the audit left nothing for it), `no-leads` (nearby with no leads), `budget`, `settings` (turned off, or the project can't run its app), `headless`, `trivial` and `other`. A stage the level never has, such as Standard's nearby, is not counted |

The text table shows these as UNIQUE, BLOCKER, UNIQUE ACC, TIME (minutes) and SKIPPED; `status --json` has them on each `stageYield` row as `uniqueFindings`, `uniqueAccepted`, `blockers`, `shouldFix`, `elapsedMs`, `timeMs`, `setupMs`, `scriptMs` and `skipped`. Together they answer whether a stage can be merged with another or skipped more often (#149): a stage with few unique accepted findings for its tokens and time adds little that the others don't.

**Which stage raised a finding.** The report records `sourceStages` on each finding in `review.json` ([review-spec.md](review-spec.md)): `explain`, `nearby`, `execute`, `report` for a claim the report raised itself, and `plan` and `audit` together for a test gap. A finding that more than one stage raised counts under each of them, and once in the level's total, so stage rows don't add up to the total. The scope finding counts under `setup`. Stages that raise no findings, such as setup, handoff and finish, still show their tokens: they are the fixed cost of a review.

**What plan, audit and the revert check produce.** Their value is mostly in the cases and verdicts the report turns into findings, so `sourceStages` alone makes them look cheap or useless. When plan or audit is marked done, ReviewKit counts what it produced and keeps it with the run (`stage_outputs`): the cases in plan.md's table and the High ones; from audit.md, its `Mapped: <n> of <m> plan cases have a test` line and the items under "Untested high-risk cases"; and the revert check's tests by verdict, when it ran on the run's head. Revert verdicts count tests, not plan cases. A count that couldn't be read is unknown, never zero, and runs from before #149 have none. The plan and audit rows of `stageYield` sum these as `outputs` (with `known`, how many runs a count covers when some lacked it), and `status --verbose` prints them under the table.

**Unattributed findings.** Reviews from before stages were recorded, and findings the report could not attribute, count under `unattributed`. They are never assigned to a guessed stage. That row has no tokens and no rate, and the level's total still includes them.

**What counts.** Only finished runs with both a usage record and finding statuses are measured; the output counts the others as left out. A finding's level is the level of the run that first raised it. Its outcome is its latest decision and status across the runs in view, so with `--since` a decision recorded by a later run outside the window does not count. Usage attribution to stages is approximate (see above). A resolved finding may have been fixed for another reason, and an open one may still be acted on. Read the rate next to the counts it rests on: a rate over a handful of findings says little. Dismissals have kinds (contradicted, decided, not-worth-it), counted per rule and model in `findingOutcomes` ([finding-lifecycle.md](finding-lifecycle.md#dismissal-kinds)); the stage yield still counts them as one "dismissed".

## Pairs of runs of one head

Stage yield says what each stage found, but not what a review would have missed without it. Reviewing the same head twice, at two levels or with one stage turned off and on, gives that counterfactual, and `compare --pairs` adds it up:

```sh
reviewkit compare --pairs              # this repository
reviewkit compare --pairs --all-repos  # every repository in the database
reviewkit compare --pairs --json
```

Runs pair when they share the repository, target, head and base, are both full or both incremental, and have the same expected paths. Only measured runs pair: finished, with a usage record and finding statuses. A head reviewed twice where one run isn't measured is counted as left out. Nothing is collected here; run `status <run> --verbose --record` first while host logs are available. QA runs are left out.

Each pair says what it varies: `level standard→deep`, a stage setting such as `nearby off→on`, `other settings`, or `repeat` for the same settings twice. Run A is the one with the lower level or the setting off; for a repeat, the earlier one. Per stage, it shows each run's state (done, or skipped and the kind of reason), input tokens, wall time, findings, and the findings that only that run raised: matched across the two runs by fingerprint, as `compare` matches them, with how many were accepted. Pairs with the same variation are then summed, so "Standard vs Deep" reads over every head reviewed at both. A stage whose "only" column stays near zero across many pairs found nothing the other run missed. Repeats show how much two runs of the same settings differ by chance; read the others against them. A head reviewed three or more times gives every pair of its runs, so a run can count in more than one pair. Time is summed only over pairs where both runs recorded it; a stage that didn't run counts as no time. Accepted is counted as stage yield counts it: each finding track's latest decision across every run in view, so a finding filed on a later push counts for the run that first raised it. A setting a run's version didn't have yet reads as off.

## Lite misses

Routing sends small changes to Lite: the thresholds are in [How it works](how-it-works.md#review-depth-and-budget) (`chooseDepth` in `scripts/review/depth.ts`). A rename counts as one change (#76), and the run's recorded routing reason then names it with `mechanical rename`. Reasons recorded before #120 counted raw hunks (`N separate diff locations`); later ones name change regions, files and non-trivial lines. These counts say how often that was enough, so the threshold and the routing changes proposed for it can be compared before and after.

```sh
reviewkit status --verbose      # "Routing" and "Lite reviews" lines, after the stage yield
reviewkit status --json          # lite, and each run's routing, liteSuggestion and escalates
reviewkit status --open         # the "Lite: routed share and misses" view
```

| Measure | Meaning |
| --- | --- |
| Routed, overridden | Reviews (not PRs: each full or incremental review counts) by level whose level came from automatic routing, and from a level flag (`--lite`, `--standard` and so on), counted apart. An uncommitted review without `--intent`, which must run at Lite, counts as overridden. Each run records what routing would have picked either way |
| Lite reviews suggesting deeper | Lite reports that suggested a deeper level (`--standard`), read from the stored report |
| Escalated | Lite reviews that a full review at a deeper level of the same PR or target followed. See below |
| Findings on lines Lite covered | That deeper review's findings on head lines the Lite review's diffs showed, by category |
| Lite misses | Blockers and Should fixes among them |
| Fast approval | Counts of recorded fast-approval verdicts and the observed misses on lines covered by ready Lite runs |

**What counts as an escalation.** A run started at Standard, Deep or Ultra, reviewing the whole change (not incremental), when the target's newest finished run is a Lite run: on that run's head, or, when a level flag asked for the deeper review, on a head that only adds commits to it. Routing that picks a deeper level on its own because the change grew is not an escalation. A run on a new head reviews only the new commits by default, so it escalates nothing; with `--full` and a level flag, it does. A Lite run counts once, for the first deeper review after it. A rebased head, where Lite's head is no longer an ancestor, is not an escalation. When the newest Lite run was incremental, the Lite runs just before it count as covered too, so the lines an earlier full Lite review saw are not lost.

**Covered lines.** At start, a Lite run records the head lines its source and test diffs showed: each hunk's new lines, and the lines on either side of a hunk that only removes code. When the deeper review is on a later head, the covered lines move with the diff between the two heads; a covered line that changed since is dropped, since the deeper review saw different code there.

**What counts.** Runs started before routing was recorded are left out of every count, and listed as left out. A deeper review's findings are its final review's findings. A miss means the deeper review raised it, not that it was right: read misses next to their outcomes in the findings timeline.

## Optional API-equivalent estimate

Pass `--rates rates.json` to estimate a monetary amount for recorded tokens using exact model IDs. Supply all four rates per million tokens in one currency. These are illustrative rates:

```json
{
  "currency": "USD",
  "source": "Example model rates",
  "asOf": "2026-11-13",
  "models": {
    "example-model": { "input": 1, "cacheWrite": 1.25, "cacheRead": 0.1, "output": 5 }
  }
}
```

The same file can be set as `rates` in your settings ([Configuration](configuration.md)). `run start` then adds an API-equivalent amount to its estimate, with the source, date and the models past reviews used. The amount is available only when every stage the run will do has per-stage history and every model in that history has a rate.

Use explicit zeroes for free categories. Any missing model rate or unknown model makes the run estimate unavailable. For incomplete collection, a numeric estimate covers the tokens recorded. The comparison includes the source, date and currency, and its JSON includes the exact rates so you can reproduce the estimate. Subscription charges are outside this estimate.
