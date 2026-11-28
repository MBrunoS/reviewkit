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

### Undoing a decision

`finding reopen` undoes the decision on a finding of a run, so it's open again, as if it had never been filed or dismissed: the next incremental run revalidates it, and a reopened dismissal stops counting toward a [suggested non-findings entry](#suggested-non-findings). It takes no `--reason` or `--kind`, and it's refused for a finding with no decision on that run. `finding status <pr>` names the run each decision is on.

It works like an undo. When an earlier run of the PR holds a decision on the same finding (filed in run 1, then dismissed in run 2), reopening run 2's brings back run 1's, as before run 2 replaced it, and `finding reopen` says so: `the earlier decision stands: filed in run 42-1`, with the command that undoes that one too. Reopening run 1's while run 2 still holds its own changes nothing in force, and `finding reopen` says that instead: `the later decision stands: dismissed in run 42-2`.

A finding id is the `findingId` in the run's review.json; `finding status <run>` lists each with its title, after a `·`. `finding file|dismiss|reopen` and `post` take its first four or more characters when no other finding of the run starts with them, and refuse a start that two share.

```sh
reviewkit finding reopen 42-2 <finding-id>
```

### Who recorded it

Every decision, and every undo, is also kept in the run's action log (`run_actions`), with where it came from: the TUI, the CLI, or an agent's session (Claude Code, Codex, or an agent ReviewKit can't name). The log keeps a decision that was undone or replaced. `finding status` ends a decided finding's line with `via <where>`, and its `--json` gives it as `decidedBy` (a run) or `decision.by` (a PR or target), each with `via` and `at`. Decisions recorded before the log (state schema 25 and earlier) have neither.

Where an action came from is read from the environment of the command that recorded it, in this order:

| Origin | When |
| --- | --- |
| The TUI | The TUI records it, or runs the command with `REVIEWKIT_ORIGIN=tui` |
| An agent | `REVIEWKIT_HEADLESS_RUN` is set (a headless review), or a host's shell: `CLAUDECODE` for Claude Code; `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED` or `CODEX_THREAD_ID` for Codex |
| The CLI | Anything else: a person's shell. A `REVIEWKIT_SESSION` alone doesn't make it an agent, since `run start` tells you to set one in your own shell for Ultra; it's recorded as the session either way |

It's a label, not authentication: anything that sets those variables changes it.

### Dismissal kinds

`finding dismiss` needs a `--kind`. Without one, or with one not listed here, it's refused with the list of kinds.

| Kind | Means | `--reason` |
| --- | --- | --- |
| `contradicted` | The code shows it's handled | Required, and must cite that code as `path:line` or `path:start-end`, such as `src/a.ts:12`. The path needs a `/` or a `.` (`./Makefile:4`, not `Makefile:4`), so a time or a URL's port doesn't count |
| `decided` | Decided outside the code: a design doc, an issue, a team call | Required: where it was decided, as a link or a short note |
| `not-worth-it` | Valid, but not worth acting on | Optional |

Dismissals recorded before kinds existed (state schema 21 and earlier) read as `unknown`. The kind shows in `finding status` and the stats export. Contradicted and decided dismissals also [suggest non-findings entries](#suggested-non-findings).

An incremental run's stage spec lists the PR's open and dismissed findings in `baselineFindings`, from execute onwards. Plan, explain and audit never see it. Each dismissed one carries its `reason` and `dismissalKind`. Report revalidates the open findings and does not raise a dismissed one again without new evidence: for a `contradicted` one, that's the cited code changing or no longer handling it.

## One review per target

The runs of one target are one review of it: a PR, one commit, a range, or one snapshot of uncommitted work. Runs share a target when they share its key (`pr-42`, `commit-<sha12>`, `range-<sha12>-<sha12>`, `uncommitted-<sha12>`). Uncommitted work gets a new key for each snapshot of the working tree, so "the same uncommitted work" means the same snapshot: after an edit, the next review starts a new target.

`finding status` takes a PR number or a target key in place of a run, and prints the target's findings merged across its runs:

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

- **Runs:** the target's code-review runs, oldest first, whatever their state. QA runs look for no findings and aren't listed.
- **Findings:** each finding of a finished run once, in the order they were first raised. It names the newest run that raised it, and its ID and details are that run's.
- **Status:** the latest one, as the next incremental run reads it. A finding filed in one run and raised again in the next reads as still there, and the line keeps the filing (`filed in run 42-1`).
- **Resolved findings stay,** marked with the run that resolved them. A finding raised again after it was resolved starts a new track, as it does for the next incremental run, so it's listed twice: once resolved, once new.
- **No statuses yet:** when no finished run of the target recorded statuses, the newest one's findings stand in, with status unknown. A decision on that run shows under `decision`, and the status stays unknown, since the next incremental run doesn't read it either.

`<run>` works as before: one run's findings, and the ones it resolved.

In `--json`, `target` is the key, `pr` the run number (negative for a target that isn't a PR) and `runs` the timeline: each run's `id`, `head`, `seq`, `level`, `state`, `incremental`, `finishedAt`, `findings` (its count) and `tracked` (whether it recorded statuses). Each entry of `findings` has:

| Field | Holds |
| --- | --- |
| `findingId`, `rule`, `path`, `startLine`, `endLine`, `quote`, `evidence`, `models` | The finding as the newest run that raised it recorded it. `evidence` is only for a finding without a path |
| `track`, `fingerprint` | The ID the finding had in the first run that raised it, and its [fingerprint](#one-fingerprint) |
| `status`, `open` | Its latest status, and whether it is open: new, still there, filed or unknown |
| `firstRaised`, `lastRaised` | The runs that first and last raised it, each as `id` and `head` |
| `resolvedBy` | The run that resolved it, when its status is resolved |
| `decision` | The latest decision on it: `status`, the `run` it was recorded on and the finding's `findingId` there (what `finding reopen` takes), `reason` and `dismissalKind` when present, and `by` ([who recorded it](#who-recorded-it)) when known |
| `decideOn` | Where a new decision goes: the newest run that records statuses and still has the finding, as `run` and `findingId`. Null when no such run has it, such as a finding decided on and then removed from every report, or one only a run from before statuses still has (a decision there would have no track, so nothing would show it). When no run of the PR records statuses, it's the newest finished run |

`lifecycle.ts` exports this view as `targetFindings(db, repo, pr)`, for the TUI.

### Posting to the PR

`reviewkit post <run>` prints the PR comment it would post, and `reviewkit post <run> --confirm <token>` posts it (#158). The comment is the report as `report <run> --show` prints it (a delivered run's rendered `review.json`, or a pre-v0.7 draft's `report.md`), without the reviewer's `Usage:` line, then the earlier findings the run no longer raises, under `## Resolved since run <id>`, where the run is the PR's newest earlier finished review. Manual check results recorded since the report (`reviewkit manual`) are rendered into the report, so its verdict counts a check that failed since; a pre-v0.7 draft's `report.md` can't be rendered again, so its recorded results follow it under `## Checked by hand since the report`. Each resolved line names the finding, its location and the run that last raised it; with nothing resolved or recorded, those sections are left out. `reviewkit finding resolved <run>` prints the resolved section on its own. `reviewkit post <run> <finding-id>…` posts only those findings, each as the TUI copies it.

The comment goes to the repository the review names only when that is the run's: the repository the run belongs to (the checkout's origin when it started), the checkout's origin now, or the one `gh pr view <N>` finds the PR in, as in a fork's checkout. A review that names no repository (before v0.7) goes to the PR's, as `gh pr view` finds it. A delivered run whose `review.json` is an older export posts its `report.md`, as the finish skill always did.

The preview ends with a short token: the first 10 hex digits of a SHA-256 of the host, repository, PR, exact body and the findings it records as filed. `--confirm` builds the comment again and posts only when it still gives that token, so what's posted is exactly what was printed: a changed report, a new recorded result, another finding, or a decision made or undone since refuses it. A token that posted once is refused, with the comment's URL.

The post is claimed in `run_actions` before it's sent, so two confirmations can't both post. A send GitHub surely refused (an HTTP 4xx, `gh` missing or logged out) deletes the claim, so the same token can be confirmed again. A send that may have arrived (a timeout, a lost connection, a 5xx, a killed process) keeps it: confirming the same token again first lists the PR's comments since the claim, and when one has exactly this body, records its URL and posts nothing; when none has, and two minutes have passed (the send can no longer be on its way), it posts. If GitHub can't be asked, it's refused and names the PR to check. The comment goes through `gh api`, as a text cleaned of escape sequences, control and invisible characters, the same cleaning the TUI draws with. Posting records the findings the comment shows as filed (`PR comment <url>`), except those already decided; a QA run's comment files none.

`reviewkit issue <run>` lists a run's issue drafts (`issues/*.md`), and `reviewkit issue <run> <draft>` shows the issue it would file, with the `found-in-review` label only when the repository has one (it's never created), and a token the same way. `--confirm <token>` files it, appends `Filed: <url>` to the draft, and records the findings whose draft names it as filed there. A lost answer is handled as for a post, looking for an issue with the same title and body. A legacy run links no findings to its drafts: record those with `finding file <run> <id> --reason <url>`. Filing doesn't need a report it can render, so an older export's drafts file too.

A run started with `--post` doesn't wait for the post: it finishes on delivery like any other, and `reviewkit closeout <run>` lists "post requested" on its `Waiting for you:` line until a post of the whole report is sent, or you decline it with `reviewkit post <run> --decline` (#158).

The token proves the text, not that a person read it: the skills show the preview and ask before confirming, and an agent must not confirm what it didn't show. Both work on a delivered run and after it finished. The finish skill posts before the finish stage records statuses, so the resolved section shows what finishing will record. `review.json` and `report.md` never carry it. A headless review posts nothing: its draft waits for a person's closeout, and that posts the same way.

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
