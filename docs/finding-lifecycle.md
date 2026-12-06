# Finding lifecycle

ReviewKit follows each finding across a PR's finished runs and records what became of it: resolved, filed, dismissed. The record lives in the local state database, not in `review.json`.

## One fingerprint

A code finding is identified by its rule, repository-relative path and whitespace-normalized quote; a finding without a path (such as scope) by its rule and evidence text. Line numbers only separate findings that share a fingerprint, so a finding keeps its identity when lines move. Changing the quote, path or rule makes a new finding; rewording a code finding's evidence does not.

Incremental reviews, `reviewkit compare` and the lifecycle all use this matcher.

## Statuses

| Status | Recorded when |
| --- | --- |
| **new** | A finishing run raises a finding no earlier run of the PR raised |
| **still there** | A finishing run raises a finding an earlier run raised |
| **resolved** | A finishing run at a new head no longer raises an open finding. A rerun at the same head resolves nothing |
| **filed** | You filed it as an issue or posted it as a PR comment |
| **dismissed** | You rejected it, with a [kind](#dismissal-kinds). It stays dismissed rather than becoming resolved |
| **unknown** | The run finished before ReviewKit recorded statuses |

New, still there and resolved are set when a run finishes. You record filed and dismissed, once the run's report is done or later:

```sh
reviewkit finding dismiss 42-2 <finding-id> --kind contradicted --reason "Retried once in src/queue.ts:88."
reviewkit finding dismiss 42-2 <finding-id> --kind decided --reason https://github.com/acme/app/issues/12
reviewkit finding dismiss 42-2 <finding-id> --kind not-worth-it --reason "Admin-only page."
reviewkit finding file 42-2 <finding-id> --reason https://github.com/acme/app/issues/12
reviewkit finding status 42-2
```

A finding id is the `findingId` in `review.json`; `finding status <run>` lists them with titles. Commands accept the first four or more characters when unambiguous. A newer decision on the same finding replaces the older one.

### Undoing a decision

```sh
reviewkit finding reopen 42-2 <finding-id>
```

Reopening makes the finding open again, as if never decided: the next incremental run revalidates it, and a reopened dismissal no longer counts toward a [suggested non-findings entry](#suggested-non-findings). It works like undo: if an earlier run holds a decision on the same finding, that one is back in force, and `reopen` says so.

### Who recorded it

Every decision and undo is kept in the run's action log with its origin: the TUI, the CLI, or an agent's session. `finding status` shows it as `via <where>` (`decidedBy` / `decision.by` in `--json`). Origin comes from the recording command's environment:

| Origin | When |
| --- | --- |
| The TUI | The TUI records it, or sets `REVIEWKIT_ORIGIN=tui` |
| An agent | `REVIEWKIT_HEADLESS_RUN` is set, or a host shell: `CLAUDECODE` (Claude Code); `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED` or `CODEX_THREAD_ID` (Codex) |
| The CLI | Anything else |

It's a label, not authentication.

### Dismissal kinds

`finding dismiss` requires `--kind`:

| Kind | Means | `--reason` |
| --- | --- | --- |
| `contradicted` | The code shows it's handled | Required: cite the code as `path:line` or `path:start-end`, with a `/` or `.` in the path (`./Makefile:4`, `src/a.ts:12`) |
| `decided` | Decided outside the code: a design doc, an issue, a team call | Required: a link or short note |
| `not-worth-it` | Valid, but not worth acting on | Optional |

Older untyped dismissals read as `unknown`. An incremental run passes open and dismissed findings to execute and later stages (never to plan, explain or audit); the report doesn't raise a dismissed finding again without new evidence, such as the cited code changing.

## One review per target

All runs of one target form one review of it. Target keys: `pr-42`, `commit-<sha12>`, `range-<sha12>-<sha12>`, `uncommitted-<sha12>`. Each snapshot of uncommitted work is its own target.

`finding status` takes a PR number or target key and merges findings across runs:

```sh
reviewkit finding status 42
reviewkit finding status commit-0123456789ab --json
```

```
PR #42: 2 runs, 3 findings, 2 open
  42-1  aaaaaaaaaaaa  standard  finished  2 findings
  42-2  bbbbbbbbbbbb  standard  finished  2 findings
F1  still there, filed in run 42-1  retry  src/task.ts:30  raised in run 42-2 (bbbbbbbbbbbb)  (https://github.com/acme/app/issues/12)
F2  resolved in run 42-2 (bbbbbbbbbbbb)  tests  src/task.ts:3  raised in run 42-1 (aaaaaaaaaaaa)
F3  new  logging  src/log.ts:8  raised in run 42-2 (bbbbbbbbbbbb)
```

- Runs are listed oldest first; QA runs aren't listed.
- Each finding appears once, with the newest run that raised it, and its latest status. A finding filed earlier and raised again reads as still there, with the filing kept.
- Resolved findings stay. One raised again after being resolved starts a new track and appears twice.
- If no run recorded statuses, the newest run's findings show with status unknown.

In `--json`, each finding carries its details plus `track`, `fingerprint`, `status`, `open`, `firstRaised`, `lastRaised`, `resolvedBy`, `decision` (with the `run` and `findingId` that `finding reopen` takes) and `decideOn` (where a new decision should go). `lifecycle.ts` exports this view as `targetFindings(db, repo, pr)`.

### Posting to the PR

`reviewkit post <run>` prints the PR comment it would post and a short token; `reviewkit post <run> --confirm <token>` posts exactly that text, once.

- The comment is the report without its `Usage:` line, followed by `## Resolved since run <id>`: earlier findings this run no longer raises (`reviewkit finding resolved <run>` prints just that). Manual results recorded since the report are rendered in.
- `reviewkit post <run> <finding-id>…` posts only those findings.
- The token is a hash of the host, repository, PR, body and findings it records. Anything that changes the text (a new result, a decision) invalidates it. A token that already posted is refused, with the comment's URL; a send that may have arrived is checked against the PR's comments before retrying.
- Posting goes through `gh api` and records the shown findings as filed.
- It posts only to the run's own repository (or the one `gh pr view` finds the PR in, for a fork).

`reviewkit issue <run>` lists issue drafts; `reviewkit issue <run> <draft>` previews one with a token, and `--confirm <token>` files it, appends `Filed: <url>` to the draft and records its findings as filed. The `found-in-review` label is used only if the repository has it.

A run started with `--post` doesn't wait for the post: `reviewkit closeout <run>` lists "post requested" under `Waiting for you:` until you post or run `reviewkit post <run> --decline`.

The token proves the text, not that a person read it: skills show the preview and ask first. A headless review never posts.

## Already settled

Two inputs record points already settled, and the report applies one rule to both (`skills/review-pr/settled.md`):

- **`comments.md`** (PRs only): the PR's review threads and top-level comments, fetched at `run start`, bots excluded, capped by `budget.limits.commentsChars`. If the fetch fails, the review goes on.
- **`non-findings.md`**: a copy of the project's `.reviewkit/org/non-findings.md` ([format](review-spec.md#local-review-inputs)).

Only the report stage (and Lite's single pass) and the verifier read them; earlier stages look at the change fresh.

The rule: a finding already raised by a thread at the same location, or described by a non-findings entry, isn't raised again without new evidence. It's listed under **Also noted** with the thread link or entry heading. With new evidence, such as a fix that doesn't hold at this head, the report raises it and names what it overrides.

### Suggested non-findings

When the same point (same rule and normalized quote, any file) is dismissed as `contradicted` or `decided` on two or more PRs of a repository, ReviewKit suggests a ready-to-paste entry for `.reviewkit/org/non-findings.md`. Only each PR's latest decision counts; `not-worth-it` and untyped dismissals never count.

Suggestions appear:

- after the `reviewkit finding dismiss` that makes a point repeat;
- under **Suggested non-findings** in `reviewkit status --verbose`;
- in `nonFindingSuggestions` in `reviewkit status --json` ([stats-export.md](stats-export.md)).

ReviewKit never writes the file. Add the entry yourself if it holds, and keep its heading: a suggestion whose heading is already in the file isn't shown again.

## Counts per rule and model

```sh
reviewkit status --verbose
reviewkit status --json
```

For each rule and each model that raised it, `status --verbose` counts this repository's findings by latest decision (filed, dismissed by kind) and whether they were resolved. A finding counts once per PR; unattributed findings count under `unknown`. In `--json` these are under `findingOutcomes`, narrowed by `--pr`, `--since` and `--all-repos` ([stats-export.md](stats-export.md)). Accepted findings per 1k tokens, by level and stage: [review-comparison.md](review-comparison.md#findings-per-token-by-stage).

These inform judgments about precision; they aren't a quality score. A resolved finding may have been fixed for another reason.
