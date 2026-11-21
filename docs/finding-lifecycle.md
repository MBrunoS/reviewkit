# Finding lifecycle

> **Audience:** reviewers who want to know what happened to findings after a review, and how often each rule or model's findings were acted on.

ReviewKit follows each finding across the finished runs of a pull request and records what became of it. This record stays in the local state database. `review.json` does not carry it.

## One fingerprint

A code finding's fingerprint is its rule, repository-relative path and whitespace-normalized quote. A finding without a path, such as the scope finding, uses its rule and normalized evidence text. Line numbers are not part of it, so a finding keeps its identity when lines move. They only separate findings that share a fingerprint, such as the same excerpt repeated in a file. When two such findings both move, the match is ambiguous and each is treated as a different finding.

ID reuse in incremental reviews, `reviewkit compare` and the lifecycle use the same matcher, so they agree on which findings are the same. Editing a quote's wording, the path or the rule makes a different finding. Rewording the evidence of a code finding does not.

## Statuses

| Status | Recorded when |
| --- | --- |
| **new** | A finishing run raises a finding no earlier run of the PR raised |
| **still there** | A finishing run raises a finding an earlier run raised |
| **resolved** | A finishing run at a new head no longer raises an earlier open finding. A rerun at the same head resolves nothing |
| **filed** | The reviewer filed it as an issue or posted it as a PR comment |
| **dismissed** | The reviewer rejected it, with an optional reason. A dismissed finding that isn't raised again stays dismissed instead of becoming resolved |
| **unknown** | The run finished before ReviewKit recorded statuses |

New, still there and resolved are derived when the finish stage completes, against the PR's earlier finished runs. The finish workflow records filed and dismissed:

```sh
reviewkit finding dismiss 42-2 <finding-id> --reason "Intended: the cache is per request."
reviewkit finding file 42-2 <finding-id> --reason https://github.com/acme/app/issues/12
reviewkit finding status 42-2
```

Decisions are accepted once the run's report is done, and also after the run finished. A newer decision on the same finding of the same run replaces the earlier one.

An incremental run's stage spec lists the PR's open and dismissed findings in `baselineFindings`, from execute onwards. Plan, explain and audit never see it. Report revalidates the open findings and does not raise a dismissed one again without new evidence.

## Counts per rule and model

```sh
reviewkit status --verbose
reviewkit status --json
```

For each rule, and each model that raised the finding, `status --verbose` counts this repository's findings by their latest decision (filed or dismissed) and whether they were resolved. A finding counts once per PR, however many runs raised it. Models come from the finding's recorded source models; findings without attribution count under `unknown`. Findings of runs finished before statuses existed are counted separately as unknown, never as new. In `status --json` these counts are under `findingOutcomes`, and `--pr`, `--since` and `--all-repos` narrow them ([stats-export.md](stats-export.md)). The same outcomes, per level and per stage that raised the finding, give accepted findings per 1k input tokens ([review-comparison.md](review-comparison.md#findings-per-token-by-stage)).

These are inputs for judging precision, not a quality score. A resolved finding may have been fixed for another reason, and a finding nobody filed or dismissed tells you nothing.
