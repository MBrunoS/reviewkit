# Budgets and evidence reuse

> **Audience:** reviewers who want a review to stay within bounds, and anyone changing how stages share what they found.

A review has two ways to keep its work bounded without losing what it proved:

- **Stages reuse evidence.** What one stage establishes, a later stage can cite instead of reading or running it again.
- **Optional work has limits and a stopping point.** Each stage gets its investigation limits from the CLI. An optional token budget is checked between stages. The report says what went unchecked.

## The evidence ledger

`reviewkit evidence add <run> --json` records one item from a running stage. `reviewkit evidence list <run> --stage <stage> [--json]` shows what that stage may use, each item with a status. Stage specs carry both commands, and `skills/review-pr/evidence.md` is the stage-facing guide.

| Kind | What's stored | Valid while |
| --- | --- | --- |
| `source` | A line range at the run's recorded head, base or merge base. The CLI reads the excerpt itself and keeps the file's blob hash | The file is unchanged at the matching revision of the run that reads it, even across runs |
| `command` | A command, exit code, short output, the environment and directory it ran in, and the content hashes of the files it depends on, read in that directory | Same run, input files unchanged in that directory, and an environment the reader confirms with `--environment`. With no recorded directory, a directory that is gone, or no confirmed environment, it's `unconfirmed` |
| `revert-check` | One pass of the revert check (`head` or `reverted`), read from `revert-check.json`. The check captured the pass's input blob ids (a symlink by its link text, as git stores it) and its start time before running it, so before switching the source or removing its worktree | Same run, each input matching what the pass pinned (reverted source at the base, everything else at the head), and a confirmed environment. Stored as a `command` item |
| `unchecked` | Work a limit, the budget, a blocker or a headless run stopped, and whether it was required | Open until `evidence resolve` closes it with newer, valid evidence from this run. The report shows open items |

Rules the CLI enforces, so coordinators don't each repeat them:

- **The blind planner stays blind.** Plan and explain work before anyone reads the PR's tests. `evidence list` withholds test files and execution results from them, and `evidence add` refuses to record those from them.
- **Fresh evidence when the context changes.** A source excerpt goes stale when its file changes at that revision. An execution result is never reused across runs: a matching head alone doesn't make it reproducible, because the database, dependencies and environment can differ. Within a run, its inputs are checked where it ran, not at the head: a probe runs in a local app worktree, and either can change while the head stays fixed. A revert check runs each pass on different contents in one worktree and then removes it, so it captures each pass's inputs before running it, and the ledger checks them against the revisions that pass pinned.
- **Retries can close gaps.** `evidence resolve <run> <item> --stage <stage> --by <evidence> [--environment <text>]` closes unchecked work with evidence recorded after it, by a running stage that may see both. The evidence must be `valid` when it resolves: a stale or unconfirmed result never closes required work, so an execution result needs `--environment`. Recording the same thing twice returns the earlier item, unless unchecked work was recorded in between: then the repeat is a new observation, so a retry that gets the same result can close the gap. A revert-check pass is the exception: it carries the time it ran, so it closes only a gap recorded before that time, and re-adding a cached report never does.
- **Incremental runs** see their baseline's evidence, revalidated against the new revisions. Baseline `unchecked` items describe another revision, so they're not carried.
- **Verification stays independent.** The verifier gets only the verification input and the code at the pinned commits, never ledger evidence or earlier conclusions. It confirms a claim only by inspecting the cited code.

The ledger holds excerpts, not transcripts: 80 lines per source item and 4000 characters of command output at most.

## Investigation limits

`budget.limits` in your settings (see [Configuration](configuration.md#review-budgets)) bounds optional investigation: extra files for plan and explain, nearby leads, execute probes and hand-off checks. A run settles its limits when it starts and keeps them in its config snapshot, so `reviewkit compare` warns when two runs had different limits. Each stage spec carries only its own limits in `budget.limits`. The stage ranks by risk, stops at the limit and records what remains as `unchecked`.

These limits are instructions. Nothing can count the files an agent opens.

## The token budget

`budget.tokens.<level>` sets a soft input-token budget for reviews at that level. It's off by default.

- **When it's checked.** `reviewkit next` is the stage boundary. With a token budget, it measures the run's usage from the host logs, the same way `reviewkit usage` does. Without one, it reads no logs. It reads the logs before taking the database lock, then rereads the budget under the lock, so a budget a reviewer raised meanwhile is kept.
- **What it can't promise.** A stage that is already running can overshoot. There is no hard token or money cap, because the host owns a running stage. If usage can't be measured, the state is `unmeasured` and the review continues.
- **What stops.** Only optional investigation: nearby and execute. Each stage it skips is also recorded as unchecked work with reason `budget`, so `review.json` says which investigation was curtailed. A stage that has already begun finishes. Plan, explain, audit and the report always run, and proven findings always reach the report.

When the budget is spent and optional work remains:

| Mode | What happens |
| --- | --- |
| Interactive | `next --json` returns no ready stages and `budget.decisionRequired: true`. The coordinator asks once: continue with `reviewkit budget <run> --continue <tokens>`, or finish with `reviewkit budget <run> --finish`. A new budget asks again only when it is spent too |
| Headless | `next` applies `budget.headless` and never waits. `skip-optional` skips nearby and execute with the reason and token counts. `continue` keeps going and records the overrun |

`reviewkit budget <run>` shows the status. `--finish` also works before the budget is spent, when the reviewer wants to stop optional work early.

## What the report says

The header gains up to three lines: **Review budget** (used against budget, and what happened), **Incomplete** (required work that couldn't be done) and **Not checked** (everything left unchecked, with the stage and why). `review.json` v0.4 carries the same in `coverage`, and `coverage.complete` is false when required work went unchecked. A headless run with incomplete required work prints that next to its result and returns `"complete": false` in `--json` output.

## Measuring a change

Don't claim a saving from one run. Pin the same PR, base and head, change one setting, and compare with `reviewkit compare <before> <after>`: it reports token categories, calls, elapsed time, settings differences (budgets and limits included) and finding changes for a person to judge. See [Compare review runs](review-comparison.md).
