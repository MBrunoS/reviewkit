# Compare review runs

How to measure what reviews cost and find, and judge whether a workflow change is worth keeping.

```sh
reviewkit status                 # find run IDs
reviewkit compare 42-1 42-2
reviewkit compare 42-1 42-2 --json
```

`compare` covers finished reviews and completed drafts (including headless Phase A drafts). It shows each run's PR and revisions, scope, level, mode, phase, ReviewKit version, and recorded settings and models; any of these can explain a difference. For a controlled comparison, review the same PR, base and head, and change one setting at a time. Settings are captured at run start.

To measure Ultra's second explainer, compare full Deep and Ultra reviews of the same revision with `stages.secondExplain` on and the other Ultra additions off. Check the two explanation stages used different models, and read the reports for disagreements: they are reviewer notes, so finding counts miss them.

## Usage and timing

`reviewkit status <run> --verbose --record` saves calls and tokens (uncached input, cache writes, cache reads, output) by stage, host and model. Finishing a review runs it for the report footer. Run it again to capture late entries. The record survives workspace trim and deleted host logs. `compare` collects usage itself when there is no usable record.

Limits: the collector sees only the logs the host exposes, stage attribution is approximate, and older runs may lack a breakdown. Missing usage is shown, not guessed.

The automated time is the union of the stage intervals from plan through report; concurrent time is the part with two or more stages active. Handoff and finish are timed separately because they can include a person. A stage's elapsed time is its last attempt's.

## Where the time goes

A run also records **spans** in `run_timings`:

| Span | Covers |
| --- | --- |
| `setup` | `run start`, with steps `args`, `target`, `housekeeping`, `fetch`, `baseline`, `diff`, `routing`, `estimate`, `context`, `workspace` |
| `stage` | One stage attempt. A retry adds a span; the failed attempt's time stays |
| `script/render`, `script/checks` | `submit`'s work inside a stage: rendering and checking the output |
| `script/usage` | Reading host logs for usage, at the budget checkpoint and at closeout |
| `revert-check` | The revert check, with steps `install`, `head`, `reverted` |
| `mutation` | Ultra's mutation check |
| `prepare` | `reviewkit prepare`, with its `install` step |
| `session` | A headless session, launch to exit; `firstWorkMs` is launch to its first stage |

Script time inside a stage is part of that stage's time. Older runs have no spans; their setup and script time read as unknown.

```sh
reviewkit status 42-1          # a "time:" line under the stages
reviewkit status 42-1 --json   # timings
```

`compare` prints setup and script time and has `timings` per run in its JSON. The stats export has the same fields ([stats-export.md](stats-export.md)).

## Estimate against actual

`run start` stores its estimate with the run. `reviewkit status <run> --verbose` and `compare` show it next to actual use, in total, by token category and by stage; `--json` has it as `estimate`. A stage that wasn't estimated (turned on later, say) shows as not estimated.

## Finding changes

`compare` matches code findings by rule, path and whitespace-normalized quote (the fingerprint the [finding lifecycle](finding-lifecycle.md) uses); findings without a path by rule and evidence. Edits can break a match, so check added and removed findings for equivalents. Counts describe output, not whether a finding was right.

## Findings per token by stage

The metric for deciding what each level keeps: a stage that uses many tokens for few accepted findings is a candidate to cut. Measure over many runs, change the workflow, then measure again on the same revisions.

```sh
reviewkit status --verbose      # the table per level
reviewkit status --json          # stageYield
```

Per level and stage:

| Measure | Meaning |
| --- | --- |
| Input tokens | Uncached input, cache writes and cache reads attributed to the stage |
| Findings | Findings the stage raised first in the PR (status **new**) |
| Accepted | Filed or resolved, and not dismissed |
| Dismissed, open | Dismissed, or no decision yet |
| Confirmed, disputed | The verifier's outcome |
| Accepted per 1k input tokens | Accepted ÷ input tokens in thousands |
| Unique, unique accepted | Findings only this stage raised: what it adds |
| Blockers, should fix | Findings in those categories |
| Time | Last attempt's wall time, summed (`elapsedMs`) |
| Time over attempts | Every attempt's time (`timeMs`); setup's row has run start's time (`setupMs`) |
| Script time | Script work under the stage (`scriptMs`) |
| Skipped | Skips by kind: `on-demand`, `no-leads`, `budget`, `settings`, `headless`, `trivial`, `other` |

- **Which stage raised a finding:** each finding's `sourceStages` in `review.json` ([review-spec.md](review-spec.md)). A finding raised by several stages counts under each, so stage rows don't sum to the total. Setup, handoff and finish raise none but still show their tokens.
- **Plan, audit and revert check output:** their value is in the cases and verdicts the report turns into findings, so ReviewKit also counts what they produced (cases planned, cases mapped, untested high-risk cases, revert verdicts) as `outputs`.
- **Unattributed:** findings with no recorded stage count under `unattributed`, with no tokens or rate.
- **What counts:** finished runs with both a usage record and finding statuses. A finding's outcome is its latest decision in view, so `--since` can miss later decisions. Read a rate next to its counts: a handful of findings says little.

## Pairs of runs of one head

Reviewing the same head twice, at two levels or with one stage toggled, shows what a review would miss without that stage:

```sh
reviewkit compare --pairs              # this repository
reviewkit compare --pairs --all-repos  # every repository in the database
reviewkit compare --pairs --json
```

Runs pair when they share repository, target, head, base, scope and full/incremental, and both are measured (usage and statuses recorded; run `status <run> --verbose --record` first). QA runs are left out.

Each pair names what it varies (`level standard→deep`, `nearby off→on`, `other settings`, or `repeat`). Per stage it shows each run's state, tokens, time, findings, and the findings only that run raised. Pairs with the same variation are summed. A stage whose "only" count stays near zero found nothing the other run missed. Read results against `repeat` pairs, which show chance variation.

## Lite misses

Routing sends small changes to Lite (thresholds in [How it works](how-it-works.md#review-depth-and-budget)). These counts show how often that was enough:

```sh
reviewkit status --verbose      # "Routing" and "Lite reviews" lines
reviewkit status --json          # lite, and each run's routing, liteSuggestion and escalates
```

| Measure | Meaning |
| --- | --- |
| Routed, overridden | Reviews by level chosen by routing vs a level flag. Uncommitted work without `--intent` counts as overridden |
| Lite reviews suggesting deeper | Lite reports that suggested a deeper level |
| Escalated | Lite reviews followed by a full, deeper review of the same target |
| Findings on lines Lite covered | That deeper review's findings on lines the Lite diff showed |
| Lite misses | Blockers and Should fixes among them |
| Fast approval | Recorded fast-approval verdicts, and misses on lines ready Lite runs covered |

An **escalation** is a full Standard, Deep or Ultra run when the target's newest finished run is Lite, on the same head or (with a level flag) a head that only adds commits. A rebase, or routing picking a deeper level by itself, isn't one. Covered lines move with the diff to the later head; changed lines drop out. A miss means the deeper review raised it, not that it was right. Runs from before routing was recorded are left out.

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
