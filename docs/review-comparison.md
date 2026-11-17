# Compare review runs

> **Audience:** reviewers measuring ReviewKit use and judging whether a workflow change is worth keeping.

Use `reviewkit runs` to find run IDs in the current repository.

```sh
reviewkit compare 42-1 42-2
reviewkit compare 42-1 42-2 --json
```

The comparison reads SQLite. It includes finished reviews and completed drafts, including published headless Phase A drafts. It shows the PR and revisions, full or incremental scope and its baseline, review level, mode, phase, ReviewKit version, and recorded settings and models. Differences in these fields can affect the result. For a controlled comparison, pin the same PR, base and head, and change one setting at a time. Settings are captured at run start. Stage model IDs and observed usage can show changes made during a run. Machine load, host settings outside ReviewKit, and reviewer experience can still vary.

## Usage and timing

`reviewkit usage <run> --record` saves calls and uncached input, cache writes, cache reads, and output by stage, host and model. The interactive finish workflow runs this command for the report footer. A comparison collects usage on demand when there is no usable record or the saved record predates closeout. Usage collected during closeout stays valid when finish is retried. If a refresh would lose measurements, the comparison keeps the saved counts and identifies records collected before closeout. Comparisons of drafts do not train depth estimates. Re-run `usage <run> --record` to capture late entries. A record survives workspace trim and deletion of host logs. Missing usage and attribution gaps are shown explicitly. The collector can only see the logs the host exposes. Stage attribution is approximate, and a closeout record can miss its last calls. Older runs may lack a saved breakdown or settings. The whole-review estimate continues to use full runs only. Per-stage estimates keep full and incremental runs apart, so an incremental run is estimated from past incremental runs.

The automated timing is the union of recorded intervals for plan through report. Concurrent time is the part of that union with two or more stages active. Idle gaps, handoff, and finish are outside the automated figure. Handoff and finish each have a separate elapsed time because their stages can include human interaction. The gap before finish measures from handoff completion, or from report completion when no handoff ran. Stage timers measure elapsed wall time, and retries can replace earlier attempt timestamps. Setup before the first stage and active human effort need separate measurement.

## Estimate against actual

`run start` stores its estimate with the run: the basis (per-stage history, or the whole-review fallback and the stages that had no history), the token categories, each stage's estimate and sample count, the stages skipped from the start, and any API-equivalent amount with its rates. `reviewkit usage <run>` and `reviewkit compare` show it next to what the run used, in total, by token category and by stage. Stages the run did that weren't estimated, such as one turned on after a budget decision, show as not estimated. `usage <run> --json` and `compare --json` include the stored record as `estimate`. Runs started before this was stored have no estimate.

## Finding changes

Code findings are matched by rule, path and whitespace-normalized quote, the same fingerprint `--since-last` uses to keep finding IDs and the [finding lifecycle](finding-lifecycle.md) uses to follow findings. Findings without a path are matched by rule and normalized evidence text. Where possible, line ranges distinguish repeated quotes. Edits to code, wording, or the rule can change the match, so inspect added and removed findings for equivalent observations. The comparison shows matched changes such as a different category, risk or verification outcome. Older Markdown-only reviews have no structured findings to compare. Counts describe the output. Judge each finding's technical correctness and value separately.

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
