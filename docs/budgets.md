# Budgets and evidence reuse

> **Audience:** reviewers who want a review to stay within bounds, and anyone changing how stages share what they found.

A review has two ways to keep its work bounded without losing what it proved:

- **Stages reuse evidence.** What one stage establishes, a later stage can cite instead of reading or running it again.
- **Optional work has limits and a stopping point.** Each stage gets its investigation limits from the CLI. An optional token budget is checked between stages. The report says what went unchecked.

## The evidence ledger

`reviewkit evidence add <run> --json` records one item, or a JSON array of items in one transaction, from a running stage. An invalid or refused item rejects the whole array and names its position. `reviewkit evidence list <run> --stage <stage> [--json]` shows what that stage may use, each item with a status. Stage specs carry both commands, and `skills/review-pr/evidence.md` is the stage-facing guide.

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

`budget.limits` in your settings (see [Configuration](configuration.md#review-budgets)) bounds optional investigation: extra files for plan and explain, nearby leads, execute probes and hand-off checks. At Standard, `additionalFiles` also bounds audit and report, and `leads` the follow-up leads plan, explain and audit trace. There a search or listing past the diff and context files (`git grep`, `git ls-tree`, Grep, Glob) is a lead too, after the first two in each stage, which are free for locating code the diff names. A run settles its limits when it starts and keeps them in its config snapshot, so `reviewkit compare` warns when two runs had different limits. Each stage spec carries only its own limits in `budget.limits`. The stage ranks by risk, stops at the limit and records what remains as `unchecked`.

Investigation limits are instructions. Nothing can count the files an agent opens.

Context limits are enforced by `run start`: `intentChars`, `signalsChars`, `callersChars`, `callerCandidates` and `commentsChars` under `budget.limits` have the defaults listed in [Configuration](configuration.md#review-budgets). Description and issue text share the intent allowance. PR identity, run warnings, the caller header and cut notices remain outside payload allowances so a zero limit still produces a usable report. Source/test diffs stay available at their recorded revisions.

Caller candidates are symbol/path pairs, ranked by whether the caller changed, then whether it shares the defining file's directory, with lexical tie breaks. The candidate cap applies before the character cap. Every cut has a visible notice and an unchecked ledger item with reason `limit`, attributed to plan because context is prepared before stages begin; a cut of `comments.md`, which only the report reads, is attributed to report. Reports render these in Not checked. A cut disables the trivial fast path; incomplete context cannot confirm a trivial claim.

## The token budget

`budget.tokens.<level>` sets a soft input-token budget for reviews at that level. Lite has one by default (200,000 input tokens); the other levels have none unless you set one. `budget.limits.<level>` overrides the shared limits for one level. By default Lite opens 2 extra files, and Standard opens 3 and follows 1 lead (decided 2026-11-19, #86). A shared limit you set replaces Standard's built-in default for it. In pilot runs of the same PR at Standard, Claude made 99 tool calls and Codex 21, and Claude's extra findings came from reasoning past the PR's claims, which is Deep's job. An explicit limit gives both models the same allowance.

**What Standard looks for.** Standard's specs limit plan, explain and audit to the intent's claims, removed behaviour, what `signals.md` flags, and untested high-risk cases. A risk past those is written as one line under `## Needs Deep` in that stage's output and isn't investigated. The report's **Deep suggested** line names it.

**Output budget.** At Standard, the specs of plan, explain, audit, execute and report carry `budget.output` (`scripts/review/depth.ts`, `STANDARD_OUTPUT`): at most 2 sentences of evidence and 1 of fix per finding, and a report of about 50 lines. `check report` warns, without failing, when a Standard `report.md` runs past that. Caps and Also noted keep every finding; none is dropped to fit.

- **When it's checked.** `reviewkit work` (and the claim `submit` makes) is the stage boundary, as is `reviewkit next`. With a token budget, it measures the run's usage from the host logs, the same way `reviewkit status <run> --verbose` does. Without one, it reads no logs. It reads the logs before taking the database lock, then rereads the budget under the lock, so a budget a reviewer raised meanwhile is kept.
- **What it can't promise.** A stage that is already running can overshoot. There is no hard token or money cap, because the host owns a running stage. If usage can't be measured, the state is `unmeasured` and the review continues.
- **What stops.** Only optional investigation: nearby and execute. Each stage it skips is also recorded as unchecked work with reason `budget`, so `review.json` says which investigation was curtailed. A stage that has already begun finishes. Plan, explain, audit and the report always run, and proven findings always reach the report.

When the budget is spent and optional work remains:

| Mode | What happens |
| --- | --- |
| Interactive | `next --json` returns no ready stages and `budget.decisionRequired: true`. No session asks any more (#158): the run waits for a person to continue with `reviewkit budget <run> --continue <tokens>`, or finish with `reviewkit budget <run> --finish`; the TUI's Stages shows both. A new budget asks again only when it is spent too |
| Headless | `next` applies `budget.headless` and never waits. `skip-optional` skips nearby and execute with the reason and token counts. `continue` keeps going and records the overrun |

`reviewkit budget <run>` shows the status. `--finish` also works before the budget is spent, when the reviewer wants to stop optional work early.

A headless Claude review at Standard runs at `--effort medium`, which overrides your `effortLevel` for that session only. Other levels keep your setting. A headless Claude review also runs without the advisor tool, whatever your `advisorModel` says.

## What the report says

The header gains up to three lines: **Review budget** (used against budget, and what happened), **Incomplete** (required work that couldn't be done) and **Not checked** (everything left unchecked, with the stage and why). `review.json` v0.4 carries the same in `coverage`, and `coverage.complete` is false when required work went unchecked. A headless run with incomplete required work prints that next to its result and returns `"complete": false` in `--json` output.

## Measuring a change

Don't claim a saving from one run. Pin the same PR, base and head, change one setting, and compare with `reviewkit compare <before> <after>`: it reports token categories, calls, elapsed time, settings differences (budgets and limits included) and finding changes for a person to judge. See [Compare review runs](review-comparison.md).

### Spec size measurement (issue 52)

Measured against `4a2809572c3e1747e95d3b2e990e49f0be64c270` on 2026-11-17 with whitespace-separated word counts (the equivalent of `wc -w`). Counts include frontmatter. This is static instruction size, not observed input/output tokens or runtime section frequency.

| Spec | Before | After |
| --- | ---: | ---: |
| `skills/review/SKILL.md` | 1575 | 1204 |
| `skills/review-plan/SKILL.md` | 2149 | 640 |
| `skills/review-explain/SKILL.md` | 1994 | 714 |
| `skills/review-audit/SKILL.md` | 2379 | 718 |
| `skills/review-execute/SKILL.md` | 1628 | 678 |
| `skills/review-nearby/SKILL.md` | 824 | 824 |
| `skills/review-report/SKILL.md` | 1731 | 673 |
| `skills/review-handoff/SKILL.md` | 1743 | 722 |
| `skills/review-finish/SKILL.md` | 1353 | 1353 |
| `skills/review-pr/categories.md` | 1447 | 1447 |
| `skills/review-pr/evidence.md` | 842 | 842 |

| Mode | Before | After | Reduction |
| --- | ---: | ---: | ---: |
| Quick | 15213 | 9063 | 40.4% |
| Standard | 17665 | 10815 | 38.8% |
| Deep | 17665 | 10815 | 38.8% |

Mode totals count the coordinator, each active stage through finish, categories and evidence once, assuming app support and default stage settings. Quick omits execute and nearby. Standard and Deep load the same spec files; their investigation depth and models differ. After totals conservatively include output.rules on every stage dispatch, even when the host reuses context. Project context, CLI contract JSON, PR data and conditional references are excluded on both sides. Reproduce by summing `wc -w` for the listed files (omit execute/nearby for Quick), then adding the shared output-rule word count six times for Quick or eight for Standard/Deep.

References are loaded on explicit triggers: direct calls, mobile changes, revert environment limitations, incremental report consolidation, verification candidates/exclusions, resume, and headless launch. No runtime usage-frequency measurements were collected. The verification reference adds 367 words when claims are eligible: Standard/Deep then load 11182 words, a 36.7% reduction from the baseline.

Live acceptance remains pending: run two pinned PRs with matching base/head before and after, record per-stage output tokens with `reviewkit status <run> --verbose --record` and `reviewkit compare`, and have a person inspect missing, merged or downgraded findings. Include a long-description/many-callers PR to judge the context cuts. Static size reduction and automated tests do not establish that findings were retained.
