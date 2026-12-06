# Exports: integrating with ReviewKit

How to get reviews and measurements out of ReviewKit: the exports, `reviewkit status --verbose`, and the stats JSON and CSV formats, which are a public contract.

## The integration surface

People read reviews in `reviewkit ui` ([tui.md](tui.md)) or with `reviewkit report <run> --show`. Tools read one of these:

| Export | What it carries | Contract |
| --- | --- | --- |
| A run's `review.json`, `reviewkit render <review.json>`, `reviewkit closeout <run\|review.json>` | One review: verdict, findings, coverage, rendered to Markdown without the database | [review-spec.md](review-spec.md), [`spec/review.schema.json`](../spec/review.schema.json) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review` | The same review as SARIF, a neutral GitHub check or a pending inline review | [review-spec.md](review-spec.md) |
| `reviewkit status --json`, `--csv runs\|stages\|findings` | Every finished review: usage, timing, stages, findings and outcomes, stage yield, routing | This doc, [`spec/stats.schema.json`](../spec/stats.schema.json) |
| `reviewkit status <N\|run> --json` | A PR's runs: state, stages, `timings`; with `--verbose`, tokens by stage, host and model | [review-comparison.md](review-comparison.md) |

Don't query the state database: its schema changes between versions. The `--json` and `--csv` formats are versioned and stable.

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
| `--since <date>` | Runs finished at or after the date (`2026-11-01` is midnight UTC; `2026-11-01T09:00+02:00` also works) |
| `--pr <N>` | Runs of pull request N |
| `--all-repos` | Every repository in the database; works outside a checkout |

Only finished runs count. Filters apply to finding outcomes too: with `--since`, only statuses recorded by runs in the window count.

## The summary

`reviewkit status --verbose` prints:
- reviews by level, full and incremental, and median tokens per review per level;
- the stages and models that used the most tokens;
- stages left failed (a retried stage counts by its final state);
- filed, dismissed (by kind) and resolved counts per rule and model ([finding-lifecycle.md](finding-lifecycle.md)), and suggested non-findings entries ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings));
- stage yield per level and stage ([review-comparison.md](review-comparison.md#findings-per-token-by-stage));
- routing and Lite misses ([review-comparison.md](review-comparison.md#lite-misses)).

Tokens here are uncached input, cache writes, cache reads and output added together.

## The JSON document

`--json` writes one document, validated against [`spec/stats.schema.json`](../spec/stats.schema.json). Fields marked † were added after version 1 shipped, so older documents may lack them.

| Field | Meaning |
| --- | --- |
| `version` | The export format version, `1` (separate from the database schema) |
| `generatedAt`, `generatedBy` | When, and which ReviewKit version |
| `filters` | `since` (ISO time or null), `pr` (number or null), `allRepos` |
| `repositories` | Repository keys: the normalised `origin` URL, such as `github.com/acme/app` |
| `runs` | One entry per finished run, oldest first. See below |
| `findingOutcomes` | `runs.tracked`/`runs.untracked` (with/without finding statuses), and `byRule` and `byModel` rows of `findings`, `filed`, `dismissed`, `resolved`, `unknown`, with `dismissedByKind` † (`contradicted`, `decided`, `not-worth-it`, `unknown`) |
| `stageYield` † | `runs` (`measured`, `noUsage`, `noStatuses`) and `levels`, each with a `total` and `stages` rows: `runs`, `findings`, `filed`, `resolved`, `accepted`, `dismissed`, `open`, `confirmed`, `disputed`, `inputTokens`, `acceptedPer1kInputTokens`, `uniqueFindings`, `uniqueAccepted`, `blockers`, `shouldFix`, `elapsedMs`, `skipped`, `timeMs`, `setupMs`, `scriptMs`; plan and audit rows add `outputs`. Meanings: [review-comparison.md](review-comparison.md#findings-per-token-by-stage) |
| `nonFindingSuggestions` † | Entries to suggest for `.reviewkit/org/non-findings.md` ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings)): `repository`, `rule`, `quote`, `evidence`, `paths`, `heading`, `entry` (Markdown to paste) and `dismissals` (`pr`, `run`, `findingId`, `path`, `kind`, `reason`) |
| `lite` † | Routing and Lite misses ([review-comparison.md](review-comparison.md#lite-misses)): `runs` (`recorded`, `unrecorded`), `routed` and `overridden` (`total` and per level), `liteRuns` (`total`, `suggested`), `escalations` (`total`, `suggested`, `sameHead`, `onCovered`, `misses`, `items`), and `fastApproval` (`ready`, `closerLook`, `readyEscalations`, `readyMisses`) when available |

Each run has:

| Field | Meaning |
| --- | --- |
| `repository`, `id`, `pr`, `target` | Repository, run ID (`42-2`, `commit-<sha12>-1`), PR (null for non-PR targets) and target key (`pr-42`, `commit-<sha12>`, …) |
| `base`, `mergeBase`, `head` | The revisions reviewed |
| `level`, `mode`, `incremental`, `previous` | Level, interactive or headless, and an incremental run's baseline |
| `scope` | Expected paths and changed paths outside them, or null |
| `version`, `settings` | ReviewKit version and settings captured at start (host, diff size, subagents, stages, models, budget, `exclude`), plus `routing`, a Lite run's `coverage` and `escalates` where recorded |
| `startedAt`, `finishedAt` | ISO times |
| `timing` | `automatedMs`, `concurrentMs`, `handoffMs`, `beforeFinishMs`, `finishMs`, stages with `missing` timing, and `setupMs`, `scriptMs` † |
| `stages` | Each stage's `state`, `reason`, `model`, `startedAt`, `endedAt`, `elapsedMs` (last attempt), and `attempts`, `attemptsMs`, `scriptMs` † |
| `stageOutputs` † | What plan and audit produced; empty for older runs |
| `timings` † | Spans ([review-comparison.md](review-comparison.md#where-the-time-goes)): `setupMs`, `scriptMs`, `setup` with `steps`, `revertCheck`, `mutation`, `prepare`, `attempts`, `scripts`, `sessions`. Each span has `name`, `stage`, `attempt`, `startedAt`, `endedAt`, `elapsedMs`, `outcome` |
| `usage` | Saved usage: `collectedAt`, `phase`, `sessions`, `total`, and `rows` of calls and tokens per stage, host and model. Null when none |
| `gaps` | Why usage is missing or incomplete, in words. Don't parse it |
| `estimate` | `basis`, `inputTokens`, `samples`, and `tokens` by category when every stage had history |
| `findings` | `total`, `byCategory`, and `items`: ID, category, risk, rule, path, lines, quote, verification, source models, `status`, `decision`, `reason`, `dismissalKind` †, `track` † (the finding's ID across a PR's runs) and `stages` † |
| `outcomes` | `new`, `stillThere`, `resolved`, `filed`, `dismissed` |
| `resolvedFindings` † | Findings this run resolved: `findingId`, `track`, `rule` |
| `withdrawnFindings` † | Findings filed or dismissed at finish and then removed from the report: `findingId`, `track`, `rule`, `status`, `decision`, `reason`, `dismissalKind`, `models`, `stages` (always empty). Counted under `unattributed` |
| `routing` † | `source` (`automatic` or `override`), `automatic` (routing's pick) and `reason` |
| `liteSuggestion` † | The report line where Lite suggested a deeper level |
| `fastApproval` † | A routed Lite review's verdict, `ready` or `closer-look` |
| `escalates` † | For a deeper review after a Lite run: `run`, `sameHead`, `liteSuggestion`, `onCovered`, `misses`, and `readyMisses` after a ready Lite run |

A field the run never recorded is null. `status` reads only what is stored, not host logs: run `reviewkit status <run> --verbose --record` while the logs exist to save usage.

## The CSV tables

`--csv <kind>` writes one table with a header row: RFC 4180 quoting, LF line ends, `true`/`false`, lists joined with `;`.

**A missing measurement is an empty cell, never zero.** Text cells starting with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'` so spreadsheets don't run them as formulas.

| Kind | One row per | Columns |
| --- | --- | --- |
| `runs` | finished run | `repository`, `run`, `pr`, `base`, `merge_base`, `head`, `level`, `mode`, `incremental`, `previous`, `version`, `host`, `subagents`, `diff_bytes`, `budget_tokens`, `expected_paths`, `outside_paths`, `started_at`, `finished_at`, `automated_ms`, `concurrent_ms`, `handoff_ms`, `before_finish_ms`, `finish_ms`, `usage_collected_at`, `calls`, `input_tokens`, `cache_write_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`, `usage_gaps`, `findings`, `blocker`, `should_fix`, `test_improvement`, `follow_up`, `new`, `still_there`, `resolved`, `filed`, `dismissed`, `estimate_basis`, `estimated_input_tokens`, `routing`, `automatic_level`, `lite_suggested`, `escalates`, `lite_misses`, `fast_approval`, `fast_approval_ready_misses`, `setup_ms`, `script_ms` |
| `stages` | run stage, then usage outside stages (`setup`, `other`) | `repository`, `run`, `pr`, `level`, `incremental`, `stage`, `state`, `reason`, `model`, `started_at`, `ended_at`, `elapsed_ms`, `calls`, `input_tokens`, `cache_write_tokens`, `cache_read_tokens`, `output_tokens`, `total_tokens`, `usage_models`, `attempts`, `attempts_ms`, `script_ms` |
| `findings` | finding of a run | `repository`, `run`, `pr`, `head`, `level`, `incremental`, `finding_id`, `category`, `risk`, `rule`, `path`, `start_line`, `end_line`, `quote`, `verification`, `models`, `status`, `decision`, `reason`, `stages`, `dismissal_kind`, `track` |

Notes: `expected_paths` and `outside_paths` are counts. `usage_gaps` joins gaps with ` | `. `usage_models` lists `host/model`. Run start's time is only in `setup_ms`. A finding raised by several runs has a row per run with the same `track`, so group by it.

## Trends across reviews

| To show | Read |
| --- | --- |
| Tokens against diff size, per level | `usage.total.tokens`, `settings.diffBytes`, `level`, `estimate.inputTokens`. CSV: `runs` |
| Tokens by stage, host and model over time | `usage.rows` and `finishedAt`. CSV: `stages` |
| Findings across a PR's runs | `findings.items` by `track`, and `resolvedFindings`. CSV: `findings` |
| Rule and model dismissal rates | `findingOutcomes.byRule` and `byModel`: `dismissed` over `findings` |
| Stage failures and skips | Each run's `stages` (`state`, `reason`) |
| Accepted findings per 1k input tokens | `stageYield` |
| Lite's routed share and misses | `lite`, and each run's `routing` and `escalates` |

Chart null or empty values as missing, not zero.

## Versioning

The JSON `version` and the CSV columns change together:
- **Additive changes keep the version:** a new JSON field, or a CSV column appended at the end. Ignore fields you don't know and read CSV columns by name.
- **Breaking changes bump it:** a renamed, removed or reordered column, or a JSON field whose meaning or type changes.

Inside ReviewKit, `statsExport(db, filter)` in `scripts/review/stats-export.ts` builds the document and `statsCsv(doc, kind)` a table.
