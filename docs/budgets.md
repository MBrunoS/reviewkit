# Budgets and evidence reuse

How a review keeps its work bounded without losing what it proved:

- **Stages reuse evidence.** What one stage establishes, a later one cites instead of redoing.
- **Optional work has limits and a stopping point.** Each stage gets investigation limits from the CLI, an optional token budget is checked between stages, and the report says what went unchecked.

## The evidence ledger

A running stage records items with `reviewkit evidence add <run> --json` (one item, or a JSON array in one transaction; one bad item rejects the array). `reviewkit evidence list <run> --stage <stage> [--json]` shows what a stage may use, with each item's status. `skills/review-pr/evidence.md` is the stage-facing guide.

| Kind | What's stored | Valid while |
| --- | --- | --- |
| `source` | A line range at the run's head, base or merge base; the CLI reads the excerpt and keeps the blob hash | The file is unchanged at that revision, even across runs |
| `command` | Command, exit code, short output, environment, directory, and hashes of the files it depends on | Same run, inputs unchanged in that directory, and an environment the reader confirms with `--environment`; otherwise `unconfirmed` |
| `revert-check` | One pass (`head` or `reverted`) from `revert-check.json`, with the inputs it pinned | Same run, inputs matching what the pass pinned, confirmed environment. Stored as a `command` item |
| `unchecked` | Work a limit, the budget, a blocker or a headless run stopped, and whether it was required | Open until `evidence resolve` closes it with newer valid evidence. The report shows open items |

Rules the CLI enforces:

- **The blind planner stays blind.** Plan and explain never see test files or execution results through the ledger, and can't record them.
- **Execution results are never reused across runs.** A matching head doesn't make a run reproducible: the database, dependencies and environment can differ.
- **Retries can close gaps.** `evidence resolve <run> <item> --stage <stage> --by <evidence> [--environment <text>]` closes unchecked work with valid evidence recorded after it. Stale or unconfirmed evidence never closes required work.
- **Incremental runs** see their baseline's evidence, revalidated against the new revisions, but not its `unchecked` items.
- **Verification stays independent.** The verifier sees only the claims and the code at the pinned commits, never ledger evidence.

The ledger holds excerpts, not transcripts: at most 80 lines per source item and 4000 characters of command output.

## Investigation limits

`budget.limits` in your settings ([Configuration](configuration.md#review-budgets)) bounds optional investigation: extra files for plan and explain, nearby leads, execute probes and hand-off checks. At Standard it also bounds audit and report, and searches past the diff count as leads after the first two per stage. A stage ranks by risk, stops at its limit and records the rest as `unchecked`. These limits are instructions: nothing can count the files an agent opens.

A run fixes its limits at start and keeps them in its config snapshot, so `reviewkit compare` warns when two runs had different limits.

**Context limits** are enforced by `run start`: `intentChars`, `signalsChars`, `callersChars`, `callerCandidates` and `commentsChars` under `budget.limits`. Every cut shows a notice and becomes an `unchecked` item with reason `limit`, listed under Not checked in the report.

## The token budget

`budget.tokens.<level>` sets a soft input-token budget per level. Lite has one by default (200,000 input tokens); other levels have none unless you set one. `budget.limits.<level>` overrides the shared limits for one level: by default Lite opens 2 extra files, and Standard opens 3 and follows 1 lead.

**What Standard looks for.** Plan, explain and audit stick to the intent's claims, removed behaviour, what `signals.md` flags, and untested high-risk cases. A wider risk goes on one line under `## Needs Deep` and the report's **Deep suggested** line names it.

**Output budget.** At Standard, stage specs carry `budget.output`: at most 2 sentences of evidence and 1 of fix per finding, and a report of about 50 lines. `check report` warns, without failing, when a Standard report runs longer. No finding is dropped to fit.

- **When it's checked:** at stage boundaries (`reviewkit work`, `submit`, `reviewkit next`), by reading host logs the way `reviewkit status <run> --verbose` does. Without a token budget no logs are read.
- **What it can't promise:** a running stage can overshoot; there is no hard cap. If usage can't be measured, the state is `unmeasured` and the review continues.
- **What stops:** only optional investigation, nearby and execute, each recorded as `unchecked` with reason `budget`. Plan, explain, audit and the report always run, and proven findings always reach the report.

When the budget is spent and optional work remains:

| Mode | What happens |
| --- | --- |
| Interactive | The run waits for a person: `reviewkit budget <run> --continue <tokens>` or `reviewkit budget <run> --finish` (the TUI's Stages shows both). A new budget asks again only when it too is spent |
| Run by ReviewKit (`run drive`, the TUI) | The launcher stops and leaves the run waiting for your decision. In the TUI, `R` asks: `c` raises the budget by another budget's worth, `f` stops optional work; either runs it on. Or answer with `reviewkit budget` and run `reviewkit run drive <run>` again |
| Headless (older ReviewKit only) | `budget.headless` applies and the run never waits: `skip-optional` skips nearby and execute, `continue` keeps going and records the overrun |

`reviewkit budget <run>` shows the status. `--finish` also stops optional work before the budget is spent.

A headless Claude review at Standard runs at `--effort medium` for that session only, and every headless Claude review runs without the advisor tool.

## What the report says

The header gains up to three lines: **Review budget** (used against budget, and what happened), **Incomplete** (required work not done) and **Not checked** (everything unchecked, one line each, with why in words; `review.json` keeps the stage and the reason code). `review.json` carries the same in `coverage`; `coverage.complete` is false when required work went unchecked, and a headless run's `--json` output returns `"complete": false`.

## Measuring a change

Don't claim a saving from one run. Pin the same PR, base and head, change one setting, record usage with `reviewkit status <run> --verbose --record`, and compare with `reviewkit compare <before> <after>`. A person still has to judge whether findings were lost. See [Compare review runs](review-comparison.md).
