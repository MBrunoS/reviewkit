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
| **dismissed** | The reviewer rejected it, with a kind saying why ([below](#dismissal-kinds)). A dismissed finding that isn't raised again stays dismissed instead of becoming resolved |
| **unknown** | The run finished before ReviewKit recorded statuses |

New, still there and resolved are derived when the finish stage completes, against the PR's earlier finished runs. The finish workflow records filed and dismissed:

```sh
reviewkit finding dismiss 42-2 <finding-id> --kind contradicted --reason "Retried once in src/queue.ts:88."
reviewkit finding dismiss 42-2 <finding-id> --kind decided --reason https://github.com/acme/app/issues/12
reviewkit finding dismiss 42-2 <finding-id> --kind not-worth-it --reason "Admin-only page."
reviewkit finding file 42-2 <finding-id> --reason https://github.com/acme/app/issues/12
reviewkit finding status 42-2
```

Decisions are accepted once the run's report is done, and also after the run finished. A newer decision on the same finding of the same run replaces the earlier one, kind included.

### Dismissal kinds

`finding dismiss` needs a `--kind`. Without one, or with one not listed here, it's refused with the list of kinds.

| Kind | Means | `--reason` |
| --- | --- | --- |
| `contradicted` | The code shows it's handled | Required, and must cite that code as `path:line` or `path:start-end`, such as `src/a.ts:12`. The path needs a `/` or a `.` (`./Makefile:4`, not `Makefile:4`), so a time or a URL's port doesn't count |
| `decided` | Decided outside the code: a design doc, an issue, a team call | Required: where it was decided, as a link or a short note |
| `not-worth-it` | Valid, but not worth acting on | Optional |

Dismissals recorded before kinds existed (state schema 21 and earlier) read as `unknown`. The kind shows in `finding status`, the stats export and the analytics page. Contradicted and decided dismissals also [suggest non-findings entries](#suggested-non-findings).

An incremental run's stage spec lists the PR's open and dismissed findings in `baselineFindings`, from execute onwards. Plan, explain and audit never see it. Each dismissed one carries its `reason` and `dismissalKind`. Report revalidates the open findings and does not raise a dismissed one again without new evidence: for a `contradicted` one, that's the cited code changing or no longer handling it.

## Already settled

Two more inputs record points that are already settled, and the report applies one rule to both (`skills/review-pr/settled.md`):

- **`comments.md`**, for a PR: `run start` fetches its review threads and top-level comments with `gh api graphql`, leaving out bots (a `Bot` author, or a login ending in `[bot]`). Each entry has the path and line, whether the thread is open, resolved or outdated, its author's association with the repository, a link, and the opening comment and latest reply, shortened, in nonce-bound untrusted tags like `intent.md`. It's capped by `budget.limits.commentsChars`, with a visible cut notice and a Not checked line. A commit, range or uncommitted review has no threads, so no `comments.md`. If the fetch fails, the file says so and the review goes on.
- **`non-findings.md`**: a copy of the project's `.reviewkit/org/non-findings.md` ([format](review-spec.md#local-review-inputs)).

Only the report stage reads them (and a Lite review's single pass, which writes the report), and the verifier, through the verification input's `context`. Plan, explain, audit, nearby and execute never do, so they still look at the change fresh.

The rule: a finding that an open or resolved thread already raises at the same location, or that a non-findings entry describes, isn't raised again without new evidence. The report lists it under **Also noted**, as "Already raised in review" with the thread's link, or "Not a problem here, per non-findings entry" with its heading (report-prose.json `settled`). With new evidence, such as a resolved thread whose fix doesn't hold at this head, the report raises it, says what's new, and names the thread or entry it overrides next to the evidence (`details[ID].overrides`). The renderer refuses a thread link `comments.md` doesn't list, and a heading `non-findings.md` doesn't have.

### Suggested non-findings

When the same point is dismissed as `contradicted` or `decided` on two or more PRs of a repository, ReviewKit suggests an entry for `.reviewkit/org/non-findings.md`. The same point means the same rule and whitespace-normalized quote, whatever the file, so one idiom dismissed in different files counts together. A finding without a path uses its rule and evidence. The scope finding never counts. In each PR only a finding's latest decision counts, so a later filing withdraws the dismissal, and several runs of one PR count as one PR. `not-worth-it` and untyped dismissals never suggest an entry: the first are valid findings, and the second don't say why.

Each suggestion is a ready-to-paste entry: a `## ` heading naming the rule and a short quote, and a body listing each PR with its dismissal kind and reason. It shows in three places:

- `reviewkit finding dismiss` prints it right after the dismissal that makes a point repeat;
- `reviewkit status --verbose` lists every suggestion under **Suggested non-findings**, after the outcome counts;
- `reviewkit status --json` carries them in `nonFindingSuggestions` ([stats-export.md](stats-export.md)).

ReviewKit never writes the file. Read the entry and, if it holds, add it yourself, rewording the reason as you see fit. Keep the heading as suggested: a suggestion whose heading the file already has isn't shown again, and one with an edited heading would be. When two suggestions would share a heading, the later ones get a number, such as `(2)`, so every heading stays unique.

## Counts per rule and model

```sh
reviewkit status --verbose
reviewkit status --json
```

For each rule, and each model that raised the finding, `status --verbose` counts this repository's findings by their latest decision (filed or dismissed) and whether they were resolved, then splits the dismissed ones by kind (CONTRADICTED, DECIDED, NOT WORTH IT, and UNTYPED for `unknown`). A finding counts once per PR, however many runs raised it. Models come from the finding's recorded source models; findings without attribution count under `unknown`. Findings of runs finished before statuses existed are counted separately as unknown, never as new. In `status --json` these counts are under `findingOutcomes`, with the split in each row's `dismissedByKind`, and `--pr`, `--since` and `--all-repos` narrow them ([stats-export.md](stats-export.md)). The same outcomes, per level and per stage that raised the finding, give accepted findings per 1k input tokens ([review-comparison.md](review-comparison.md#findings-per-token-by-stage)).

These are inputs for judging precision, not a quality score. A resolved finding may have been fixed for another reason, and a finding nobody filed or dismissed tells you nothing.
