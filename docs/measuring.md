# Measuring and Exporting Reviews

What reviews cost and find, how to compare runs, and how tools read ReviewKit's data. Measurement waits for real data; nothing here changes how a review runs.

## Exports

People read reviews in `reviewkit ui` or with `reviewkit report <run> --show`. Tools read one of these. Don't query the state database: its schema changes between versions.

| Export | What it carries | Contract |
| --- | --- | --- |
| A run's `review.json`, `reviewkit render <review.json>`, `reviewkit closeout <run\|review.json>` | One review: verdict, findings, coverage, rendered without the database | [review-spec.md](review-spec.md) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review` | The same review as SARIF, a neutral GitHub check or a pending inline review | [review-spec.md](review-spec.md) |
| `reviewkit status --json`, `--csv runs\|stages\|findings` | Every finished review: usage, timing, stages, findings and outcomes, stage yield, routing | [`spec/stats.schema.json`](../spec/stats.schema.json) |

```sh
reviewkit status --verbose                 # a short summary
reviewkit status --json > stats.json       # one versioned document
reviewkit status --csv findings --since 2026-11-01 --pr 42
reviewkit status --json --all-repos        # works outside a checkout
```

`--since <date>` keeps runs finished at or after it, `--pr <N>` one pull request; only finished runs count. The JSON is validated against the schema, which lists every field. CSV has a header row, RFC 4180 quoting, and lists joined with `;`. **A missing measurement is an empty cell, never zero.** A cell starting with `=`, `+`, `-`, `@` gets a leading `'` so spreadsheets don't run it. A finding raised by several runs has a row per run with the same `track`. Additive changes (a new JSON field, a CSV column at the end) keep the version, so read columns by name; anything else bumps it.

## Usage, time and estimates

`reviewkit status <run> --verbose --record` saves calls and tokens (uncached input, cache writes, cache reads, output) by stage, host and model, read from the host's logs. Finishing a review does it for the report footer, and the record survives deleted logs. Stage attribution is approximate, and missing usage is shown, not guessed. `run start` stores its estimate with the run, and `status --verbose` and `compare` show it beside actual use.

Time: the automated time is the union of the stage intervals from plan through report; handoff and finish are timed separately because they can include a person. A run also records spans (setup, each stage attempt, script work, the revert check, agent sessions); `reviewkit status 42-1 --json` has them as `timings`. Older runs read as unknown.

## Comparing runs

```sh
reviewkit compare 42-1 42-2 [--json]
reviewkit compare --pairs [--all-repos]     # runs of one head reviewed more than once
```

`compare` shows each run's scope, level, ReviewKit version and recorded settings and models, usage and timing, and which findings were added or removed (matched by rule, path and normalized quote, so edits can break a match). For a controlled comparison, review the same PR, base and head, and change one setting at a time. Don't claim a saving from one run, and judge yourself whether findings were lost.

`--pairs` pairs runs that share repository, target, head, base, scope and full/incremental, and both are measured. Each pair names what it varies (`level standard→deep`, `nearby off→on`, or `repeat`, which shows chance variation); per stage it shows tokens, time and the findings only that run raised. A stage whose "only" count stays near zero found nothing the other run missed.

**Findings per token by stage** (`status --verbose`, `stageYield` in the JSON) decides what each level keeps: per stage it counts input tokens, findings raised first in the PR, how many were accepted (filed or resolved, not dismissed), the verifier's confirmed and disputed, accepted per 1k input tokens, and **unique** findings only that stage raised. A finding several stages raised counts under each, so rows don't sum. Read a rate next to its counts: a handful of findings says little.

**Lite misses** show whether routing to Lite was enough: a deeper full review of the same target after a Lite one is an escalation, and the Blockers and Should fixes it raised on lines the Lite diff showed are misses. A rebase, or routing choosing a deeper level by itself, isn't one.

## Cost in money

`--rates rates.json` estimates an amount for recorded tokens, per exact model ID, with all four rates per million tokens in one currency. Set the same file as `rates` in your settings and `run start` adds the amount to its estimate when every stage has history and every model has a rate. Subscription charges are outside it ([Who pays](../README.md#good-to-know)).

```json
{
  "currency": "USD", "source": "Example model rates", "asOf": "2026-11-13",
  "models": { "example-model": { "input": 1, "cacheWrite": 1.25, "cacheRead": 0.1, "output": 5 } }
}
```
