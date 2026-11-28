# Exports: integrating with ReviewKit

> **Audience:** anyone who wants ReviewKit's reviews or measurements outside it: in a spreadsheet, a notebook, a team dashboard, CI or another tool. It lists the exports that are the way to integrate, then covers `reviewkit status --verbose`, its filters, and the stats JSON and CSV formats, which are a public contract.

## The integration surface

A person reads reviews and their history in the terminal UI, `reviewkit ui` ([tui.md](tui.md)), or prints one with `reviewkit report <run> --show`. Anything else reads one of these exports. ReviewKit writes no web pages: `report --html|--open|--out` and `status --html|--open|--out` were removed (#167, 2026-11).

| Export | What it carries | Contract |
| --- | --- | --- |
| A run's `review.json`, `reviewkit render <review.json>`, `reviewkit closeout <run\|review.json>` | One review: its verdict, findings, coverage and report inputs, rendered to Markdown without the database | [review-spec.md](review-spec.md), [`spec/review.schema.json`](../spec/review.schema.json) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review` | The same review as SARIF, a neutral GitHub check or a pending inline review | [review-spec.md](review-spec.md) |
| `reviewkit status --json`, `--csv runs\|stages\|findings` | Every finished review: usage, timing, stages, findings and their outcomes, stage yield, routing and Lite misses | This doc, [`spec/stats.schema.json`](../spec/stats.schema.json) |
| `reviewkit status <N\|run> --json` | A PR's runs: state, stages, disposition and where the time went (`timings`); with `--verbose`, the tokens by stage, host and model from the host logs | [review-comparison.md](review-comparison.md) |

The state database is internal, and its schema changes between versions. Don't query it. `reviewkit status` reads the finished reviews it holds: `--verbose` summarizes them, and `--json` and `--csv` write them in a versioned format that stays stable. With a PR number instead, `reviewkit status 42` shows that PR's runs and their stages.

```sh
reviewkit status --verbose               # a short summary
reviewkit status --json > stats.json      # one versioned document
reviewkit status --csv runs > runs.csv    # one flat table: runs, stages or findings
reviewkit status --csv findings --since 2026-11-01 --pr 42
reviewkit status --json --all-repos
```

## Filters

| Flag | Keeps |
| --- | --- |
| `--since <date>` | Runs finished at or after the date. A bare date (`2026-11-01`) means midnight UTC. A time with an offset (`2026-11-01T09:00+02:00`) is also accepted |
| `--pr <N>` | Runs of pull request N |
| `--all-repos` | Every repository in the database, not only the current one. It also works outside a checkout |

Only finished runs count. Filters apply to the finding outcome counts too: with `--since`, only statuses that runs in the window recorded count.

## The summary

`reviewkit status --verbose` prints:
- the number of reviews by level, full and incremental;
- the median tokens per review for each level, over runs with recorded usage;
- the stages and models that used the most tokens;
- stages left failed. Stage retries replace the earlier attempt, so a failed stage that was retried is not counted;
- filed, dismissed and resolved counts per rule and per model, with dismissals split by kind ([finding-lifecycle.md](finding-lifecycle.md));
- suggested non-findings entries, when any ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings));
- per level and stage: input tokens, findings, accepted, dismissed and open findings, and accepted findings per 1k input tokens ([review-comparison.md](review-comparison.md#findings-per-token-by-stage));
- reviews by level, routed and overridden apart, Lite reviews followed by a deeper review, and that review's findings on lines Lite covered ([review-comparison.md](review-comparison.md#lite-misses)).

Tokens here are uncached input, cache writes, cache reads and output added together.

## The JSON document

`--json` writes one document. [`spec/stats.schema.json`](../spec/stats.schema.json) is its schema. `statsProblems` in `scripts/review/stats-export.ts` validates against it.

| Field | Meaning |
| --- | --- |
| `version` | The export format version, `1`. It is separate from the database schema |
| `generatedAt`, `generatedBy` | When, and which ReviewKit version, wrote it |
| `filters` | `since` (ISO time or null), `pr` (number or null) and `allRepos` |
| `repositories` | Repository keys covered: the normalised `origin` URL, such as `github.com/acme/app` |
| `runs` | One entry per finished run, oldest finish first. See below |
| `findingOutcomes` | `runs.tracked` and `runs.untracked` (runs with and without finding statuses), and `byRule` and `byModel` counts of `findings`, `filed`, `dismissed`, `resolved` and `unknown`. Each row's `dismissedByKind` splits `dismissed` into `contradicted`, `decided`, `not-worth-it` and `unknown` (dismissed before kinds existed); added after version 1 shipped, so older documents may lack it |
| `stageYield` | Findings per input token by level and stage. `runs` counts the `measured` runs (usage and statuses both recorded) and those left out: `noUsage` and `noStatuses`. `levels` has one entry per level with a `total` and `stages` rows, each with `runs`, `findings`, `filed`, `resolved`, `accepted`, `dismissed`, `open`, `confirmed`, `disputed`, `inputTokens` and `acceptedPer1kInputTokens`, and, added later (#149), `uniqueFindings`, `uniqueAccepted`, `blockers`, `shouldFix`, `elapsedMs` and `skipped` (skips by kind of reason), and (#152) `timeMs` (the stage's time over every attempt where recorded, else its last attempt's; run start's on the setup row), `setupMs` (run start's time, on the setup row and the total) and `scriptMs` (script work recorded under the stage; in the total, all of it); the plan and audit rows also carry `outputs`, what they produced summed over the runs that recorded it. Each run has `stageOutputs`, what its plan and audit produced (cases planned and High, cases mapped of assessed, untested high-risk, revert tests by verdict), empty for runs before it was recorded. See [review-comparison.md](review-comparison.md#findings-per-token-by-stage). Added after version 1 shipped, so older documents may lack it |
| `nonFindingSuggestions` | Entries to suggest for `.reviewkit/org/non-findings.md`: the same point dismissed as contradicted or decided on two or more PRs ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings)). Each has `repository`, `rule`, `quote` (normalized; null for a finding without a path), `evidence` (for one without a path, else null), `paths`, `heading`, `entry` (the Markdown to paste) and `dismissals`: `pr`, `run`, `findingId`, `path`, `kind` and `reason`, the latest decision on that finding in that PR. Headings the repository's file already has are left out, except with `--all-repos`. Added after version 1 shipped, so older documents may lack it |
| `lite` | Routing and Lite misses ([review-comparison.md](review-comparison.md#lite-misses)). `runs`: `recorded` and `unrecorded` (started before routing was recorded, left out). `routed` and `overridden`: `total` and a count per level. `liteRuns`: `total` and `suggested` (the report suggested a deeper level). `escalations`: `total`, `suggested`, `sameHead`, `onCovered` (findings on lines Lite covered, by category), `misses` (Blockers and Should fixes among them) and `items`, one per escalation with `repository`, `lite`, `run`, `level`, `sameHead`, `suggested`, `onCovered` and `misses`. When available, `fastApproval` counts the recorded `ready` and `closerLook` outcomes, deeper reviews that followed at least one ready Lite run (`readyEscalations`), and their Blockers and Should fixes on lines those ready runs saw (`readyMisses`). Added after version 1 shipped, so older documents may lack it |

Each run has:

| Field | Meaning |
| --- | --- |
| `repository`, `id`, `pr`, `target` | Where the run belongs, and its run ID (`42-2`, or `commit-<sha12>-1` for a commit). `pr` is null for a commit, range or uncommitted review, and `target` is the target key (`pr-42`, `commit-<sha12>`, …). Exports from before targets have no `target` |
| `base`, `mergeBase`, `head` | The revisions reviewed |
| `level`, `mode`, `incremental`, `previous` | Review level, interactive or headless, and for an incremental run the baseline run |
| `scope` | Expected paths and changed paths outside them, or null when none were stated or the run predates scope checks |
| `version`, `settings` | The ReviewKit version and the settings captured at start: host, diff size, subagents, optional stages, configured models, budget and exclusions (`exclude`: patterns and matched files). Runs started since #97 also have `routing`, a Lite run's `coverage` (covered head lines per path, as `[start, end]` ranges) and, for an escalation, `escalates` (the Lite run, its head, and its coverage moved to this head). Null for runs that predate them |
| `startedAt`, `finishedAt` | ISO times |
| `timing` | `automatedMs`, `concurrentMs`, `handoffMs`, `beforeFinishMs`, `finishMs` and the stages with `missing` timing, as in [review-comparison.md](review-comparison.md), and, added later (#152), `setupMs` (run start) and `scriptMs` (all script work: render, checks, and host-log reads for usage at the budget checkpoint and closeout), null when not recorded |
| `stages` | Each run stage: `state`, `reason`, recorded `model`, `startedAt`, `endedAt`, `elapsedMs` (its last attempt). Added later (#152): `attempts` and `attemptsMs`, every recorded attempt and their time summed, failed ones included, and `scriptMs`; null for runs before they were recorded |
| `timings` | Where the run's time went ([review-comparison.md](review-comparison.md#where-the-time-goes)): `setupMs`, `scriptMs`, `setup` with its `steps`, `revertCheck` (one per check, with its passes as `steps`), `mutation`, `prepare`, `attempts` (every stage attempt), `scripts` and headless `sessions` (with `firstWorkMs`). Each span has `name`, `stage`, `attempt`, `startedAt`, `endedAt`, `elapsedMs` and `outcome`. Null for runs before #152; added after version 1 shipped |
| `usage` | The saved usage record: `collectedAt`, `phase`, `sessions`, `total` and `rows` of calls and tokens per stage, host and model. Null when none was recorded |
| `gaps` | Why usage is missing or incomplete, in words. The wording can change; don't parse it |
| `estimate` | The estimate made at run start: `basis`, `inputTokens`, `samples`, and `tokens` by category when every stage had history. Null for runs started before estimates were stored |
| `findings` | `total`, `byCategory`, and `items`: each finding's ID, category, risk, rule, path, lines, quote, verification outcome, source models, lifecycle `status`, reviewer `decision` and `reason`, `dismissalKind`: `contradicted`, `decided`, `not-worth-it`, `unknown` for a dismissal recorded before kinds, or null when not dismissed (added after version 1 shipped), `track`: the ID the finding had in the first run of the PR that raised it, the same in every run that raises it again (null before statuses; added after version 1 shipped), and `stages`: the stages that raised it, `setup` for the scope finding, empty when the review did not record them (added after version 1 shipped). Null for older reviews kept only as Markdown |
| `outcomes` | What the run recorded: `new`, `stillThere`, `resolved`, `filed`, `dismissed`. Null when the run predates finding statuses |
| `resolvedFindings` | The findings this run resolved: `findingId`, `track` and `rule`. Null when the run predates finding statuses. Added after version 1 shipped, so older documents may lack it |
| `withdrawnFindings` | Findings the run raised that its final review left out: the reviewer filed or dismissed them at finish, then removed them from the report. Each has `findingId`, `track`, `rule`, `status`, `decision`, `reason`, `dismissalKind` (added later, as in `findings`), `models` and `stages` (always empty: the stages went with the replaced review). `outcomes` and the stage yield count them, under `unattributed`. Null when the run predates finding statuses. Added after version 1 shipped (#86) |
| `routing` | How the level was chosen: `source` (`automatic` or `override`), `automatic` (what routing would have picked) and `reason`. Null for runs started before it was recorded. Added after version 1 shipped |
| `liteSuggestion` | The report line where Lite suggested a deeper level, or null. Added after version 1 shipped |
| `fastApproval` | A routed Lite PR review's recorded fast-approval verdict, `ready` or `closer-look`. Null when absent. Older exports may omit this field |
| `escalates` | For a full, deeper review that followed a Lite run: the Lite `run`, `sameHead`, the Lite report's `liteSuggestion`, `onCovered` (this run's findings on lines Lite covered, by category) and `misses`. `readyMisses` is present for deeper reviews that followed a ready Lite run and counts misses on lines those ready runs saw. Null when the review followed no Lite run. Added after version 1 shipped |

`status` reads what is stored and does not read host logs. Run `reviewkit status <run> --verbose --record` while the logs exist to save a run's usage.

## The CSV tables

`--csv <kind>` writes one table with a header row. Cells are RFC 4180: quoted when they contain a comma, quote or line break. Lines end with LF. Booleans are `true` and `false`. Lists are joined with `;`.

**A missing measurement is an empty cell, never zero.** A run without a usage record has empty token cells. A stage with no usage attributed to it has empty token cells even when the run has a record. A run without statuses has empty outcome cells.

Text cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'`, so a spreadsheet doesn't run them as formulas. Quotes and reasons come from pull requests and reviewers.

| Kind | One row per | Columns |
| --- | --- | --- |
| `runs` | finished run | `repository`, `run`, `pr`, `base`, `merge_base`, `head`, `level`, `mode`, `incremental`, `previous`, `version`, `host`, `subagents`, `diff_bytes`, `budget_tokens`, `expected_paths`, `outside_paths`, `started_at`, `finished_at`, `automated_ms`, `concurrent_ms`, `handoff_ms`, `before_finish_ms`, `finish_ms`, `usage_collected_at`, `calls`, `input_tokens`, `cache_write_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`, `usage_gaps`, `findings`, `blocker`, `should_fix`, `test_improvement`, `follow_up`, `new`, `still_there`, `resolved`, `filed`, `dismissed`, `estimate_basis`, `estimated_input_tokens`, `routing`, `automatic_level`, `lite_suggested`, `escalates`, `lite_misses`, `fast_approval`, `fast_approval_ready_misses`, `setup_ms`, `script_ms` |
| `stages` | run stage, then usage outside the run's stages (`setup`, `other`) | `repository`, `run`, `pr`, `level`, `incremental`, `stage`, `state`, `reason`, `model`, `started_at`, `ended_at`, `elapsed_ms`, `calls`, `input_tokens`, `cache_write_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`, `usage_models`, `attempts`, `attempts_ms`, `script_ms` |
| `findings` | finding of a run | `repository`, `run`, `pr`, `head`, `level`, `incremental`, `finding_id`, `category`, `risk`, `rule`, `path`, `start_line`, `end_line`, `quote`, `verification`, `models`, `status`, `decision`, `reason`, `stages`, `dismissal_kind`, `track` |

`expected_paths` and `outside_paths` are counts. `routing` is `automatic` or `override`, and `automatic_level` what routing would have picked; both are empty for runs started before routing was recorded. `lite_suggested` is filled for a Lite run with routing recorded. `escalates` names the Lite run a deeper review followed, and `lite_misses` counts its Blockers and Should fixes on lines Lite covered. `fast_approval` carries the Lite verdict when recorded. `fast_approval_ready_misses` counts misses on lines covered by ready Lite runs. `setup_ms` and `script_ms` are the run's setup and script time, and a stage's `attempts`, `attempts_ms` and `script_ms` its recorded attempts, their time and its script work; all empty for runs before #152. Run start's time is only in `setup_ms`: the `setup` usage row's `elapsed_ms` stays empty. `usage_gaps` joins the run's gaps with ` | `. A stage's tokens are summed over hosts and models; `usage_models` lists them as `host/model`. A finding raised again by a later run has a row for each run, with the same `track` (the finding's lifecycle track, as in the JSON; empty before statuses, and added after version 1 shipped, #167), so rows of one finding across a PR's runs group by it.

## Trends across reviews

The numbers to chart across reviews are all in the JSON document; the CSV tables carry the per-run, per-stage and per-finding ones. Each is a measurement a run recorded: one it never recorded is null in JSON and an empty cell in CSV, so chart it as missing, not as zero.

| To show | Read |
| --- | --- |
| Tokens by category against diff size, per level | Each run's `usage.total.tokens` (`input`, `cacheWrite`, `cacheRead`, `output`), `settings.diffBytes`, `level` and `estimate.inputTokens`, with `gaps` for usage known to be incomplete. CSV: `runs`' token columns, `diff_bytes` and `estimated_input_tokens` |
| Tokens by stage and by host and model, per run over time | Each run's `usage.rows` (`stage`, `agent`, `model`, `tokens`) and `finishedAt`. CSV: one `stages` row per stage, with `usage_models` |
| Findings across a PR's runs | Each run's `findings.items` (`status`, `decision`, `dismissalKind`, `reason`), linked across runs by `track`, and `resolvedFindings`. CSV: `findings`, by `track` |
| Rule and model hit and dismissal rates | `findingOutcomes.byRule` and `byModel`, with `dismissedByKind`. The rate is `dismissed` over `findings`; leave out a rule with no tracked findings rather than reading it as 0% |
| Stage failures and skips, with their reasons | Each run's `stages` (`state`, `reason`). CSV: `stages`' `state` and `reason` |
| Accepted findings per 1k input tokens, by level and stage, and time next to tokens | `stageYield` |
| Lite's routed share and misses | `lite`, and each run's `routing` and `escalates` |

## Versioning

The JSON `version` and the CSV columns change together:
- **Additive changes keep the version.** A new JSON field, or a new CSV column appended at the end of its table. Consumers should ignore fields and columns they don't know, and read CSV columns by name.
- **Breaking changes bump the version.** A renamed, removed or reordered CSV column, or a JSON field whose meaning or type changes.

Code inside ReviewKit that needs the export, such as `reviewkit compare`'s pairs, calls `statsExport(db, filter)` in `scripts/review/stats-export.ts` for the document, and `statsCsv(doc, kind)` for a table.
