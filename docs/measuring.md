# Measuring and exporting reviews

What reviews cost and find, how to compare runs, and how tools read ReviewKit's data. Measurement waits for real data; nothing here changes how a review runs.

## The integration surface

People read reviews in `reviewkit ui` ([tui.md](tui.md)) or with `reviewkit report <run> --show`. Tools read one of these:

| Export | What it carries | Contract |
| --- | --- | --- |
| A run's `review.json`, `reviewkit render <review.json>`, `reviewkit closeout <run\|review.json>` | One review: verdict, findings, coverage, rendered to Markdown without the database | [review-spec.md](review-spec.md), [`spec/review.schema.json`](../spec/review.schema.json) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review` | The same review as SARIF, a neutral GitHub check or a pending inline review | [review-spec.md](review-spec.md) |
| `reviewkit status --json`, `--csv runs\|stages\|findings` | Every finished review: usage, timing, stages, findings and outcomes, stage yield, routing | [`spec/stats.schema.json`](../spec/stats.schema.json) |
| `reviewkit status <N\|run> --json` | A PR's runs: state, stages, `timings`; with `--verbose`, tokens by stage, host and model | This doc |

Don't query the state database: its schema changes between versions. The `--json` and `--csv` formats are versioned and stable.

```sh
reviewkit status --verbose               # a short summary
reviewkit status --json > stats.json      # one versioned document
reviewkit status --csv runs > runs.csv    # one flat table: runs, stages or findings
reviewkit status --csv findings --since 2026-11-01 --pr 42
reviewkit status --json --all-repos
```

| Filter | Keeps |
| --- | --- |
| `--since <date>` | Runs finished at or after the date (`2026-11-01` is midnight UTC; `2026-11-01T09:00+02:00` also works) |
| `--pr <N>` | Runs of pull request N |
| `--all-repos` | Every repository in the database; works outside a checkout |

Only finished runs count. Filters apply to finding outcomes too: with `--since`, only statuses recorded by runs in the window count.

**The JSON document** is validated against [`spec/stats.schema.json`](../spec/stats.schema.json), which lists every field. Its top level has `version`, `generatedAt`, `generatedBy`, `filters`, `repositories`, `runs` (one per finished run, oldest first), `findingOutcomes` (by rule and by model), `stageYield`, `nonFindingSuggestions` ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings)) and `lite`. A field the run never recorded is null; `status` reads only what is stored, not host logs, so run `reviewkit status <run> --verbose --record` while the logs exist to save usage.

**The CSV tables** (`--csv runs`, `stages`, `findings`) have a header row, RFC 4180 quoting, LF line ends and lists joined with `;`. **A missing measurement is an empty cell, never zero.** Text cells starting with `=`, `+`, `-`, `@`, a tab or a carriage return get a leading `'` so spreadsheets don't run them as formulas. A finding raised by several runs has a row per run with the same `track`, so group by it.

**Versioning.** Additive changes keep the version (a new JSON field, or a CSV column appended at the end): ignore fields you don't know and read CSV columns by name. A renamed, removed or reordered column, or a field whose meaning or type changes, bumps it.

## Compare review runs

```sh
reviewkit status                 # find run IDs
reviewkit compare 42-1 42-2
reviewkit compare 42-1 42-2 --json
```

`compare` covers finished reviews and completed drafts. It shows each run's PR and revisions, scope, level, mode, phase, ReviewKit version, and recorded settings and models; any of these can explain a difference. For a controlled comparison, review the same PR, base and head, and change one setting at a time. Settings are captured at run start. Don't claim a saving from one run, and judge yourself whether findings were lost.

`reviewkit status <run> --verbose --record` saves calls and tokens (uncached input, cache writes, cache reads, output) by stage, host and model. Finishing a review runs it for the report footer. The record survives workspace trim and deleted host logs. Limits: the collector sees only the logs the host exposes, stage attribution is approximate, and older runs may lack a breakdown. Missing usage is shown, not guessed.

**Finding changes.** `compare` matches code findings by rule, path and whitespace-normalized quote (the fingerprint the [finding lifecycle](finding-lifecycle.md) uses). Edits can break a match, so check added and removed findings for equivalents. Counts describe output, not whether a finding was right.

## Where the time goes

The automated time is the union of the stage intervals from plan through report; concurrent time is the part with two or more stages active. Handoff and finish are timed separately because they can include a person. A stage's elapsed time is its last attempt's.

A run also records **spans**: `setup` (`run start`, with its steps), `stage` (one attempt; a retry adds a span), `script/render`, `script/checks` and `script/usage` (script work inside a stage), `revert-check`, `prepare` and `session` (an agent session, launch to exit). Script time inside a stage is part of that stage's time. Older runs have no spans; their setup and script time read as unknown.

```sh
reviewkit status 42-1          # a "time:" line under the stages
reviewkit status 42-1 --json   # timings
```

## Estimate against actual

`run start` stores its estimate with the run. `reviewkit status <run> --verbose` and `compare` show it next to actual use, in total, by token category and by stage; `--json` has it as `estimate`. A stage that wasn't estimated (turned on later, say) shows as not estimated.

## Findings per token by stage

The metric for deciding what each level keeps: a stage that uses many tokens for few accepted findings is a candidate to cut. Measure over many runs, change the workflow, then measure again on the same revisions: `reviewkit status --verbose` prints the table per level, `status --json` has `stageYield`.

Per level and stage it counts the input tokens attributed to the stage, the findings the stage raised first in the PR, how many were **accepted** (filed or resolved, and not dismissed), dismissed or still open, the verifier's confirmed and disputed, accepted per 1k input tokens, the findings only this stage raised (**unique**), blockers and should fix, time, and skips by kind.

- **Which stage raised a finding:** each finding's `sourceStages` in `review.json`. A finding raised by several stages counts under each, so stage rows don't sum to the total. Setup, handoff and finish raise none but still show their tokens.
- **Plan, audit and revert check output** is counted too (cases planned, cases mapped, untested high-risk cases, revert verdicts) as `outputs`.
- **Unattributed:** findings with no recorded stage count under `unattributed`, with no tokens or rate.
- **What counts:** finished runs with both a usage record and finding statuses. A finding's outcome is its latest decision in view, so `--since` can miss later decisions. Read a rate next to its counts: a handful of findings says little.

### Pairs of runs of one head

Reviewing the same head twice, at two levels or with one stage toggled, shows what a review would miss without that stage:

```sh
reviewkit compare --pairs              # this repository
reviewkit compare --pairs --all-repos  # every repository in the database
reviewkit compare --pairs --json
```

Runs pair when they share repository, target, head, base, scope and full/incremental, and both are measured (usage and statuses recorded). QA runs are left out. Each pair names what it varies (`level standard→deep`, `nearby off→on`, `other settings`, or `repeat`); per stage it shows each run's state, tokens, time, findings, and the findings only that run raised. A stage whose "only" count stays near zero found nothing the other run missed. Read results against `repeat` pairs, which show chance variation.

## Lite misses

Routing sends small changes to Lite (thresholds in [How it works](how-it-works.md#review-depth-and-budget)). `reviewkit status --verbose` ("Routing" and "Lite reviews" lines) and `status --json` (`lite`, and each run's `routing`, `liteSuggestion` and `escalates`) show how often that was enough: reviews routed vs overridden (uncommitted work without `--intent` counts as overridden), Lite reports that suggested a deeper level, and **escalations**: a full Standard or Deep run when the target's newest finished run is Lite, on the same head or (with a level flag) a head that only adds commits. A rebase, or routing picking a deeper level by itself, isn't one. The deeper review's findings on lines the Lite diff showed are counted, and the Blockers and Should fixes among them are **Lite misses**. A miss means the deeper review raised it, not that it was right. Runs from before routing was recorded are left out.

## Optional API-equivalent estimate

`--rates rates.json` estimates an amount for recorded tokens, per exact model ID, with all four rates per million tokens in one currency:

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

For example, `reviewkit compare 42-1 42-2 --rates rates.json`. Set the same file as `rates` in your settings ([Configuration](configuration.md)) and `run start` adds the amount to its estimate, when every stage has history and every model has a rate. Use explicit zeroes for free categories; a missing rate makes the estimate unavailable. Subscription charges are outside it ([Who pays for a review](../README.md#who-pays-for-a-review)).
