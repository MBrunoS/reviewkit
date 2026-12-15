# Choosing a review

A review has three choices, each with a default. The TUI's start wizard (`reviewkit`, then `n`) asks them one step at a time and shows each level's estimate ([The TUI](tui.md#starting-a-review)); `reviewkit run start --help` lists the flags.

| Choice | Default | Change it when |
| --- | --- | --- |
| **Target**: what to review | The branch's open PR, else uncommitted work, else the branch's commits | You mean another PR, a commit, a range, or only what's staged |
| **Level**: how deep | Picked from the change's size and risk | You want a quicker look, or more than routing gave you |
| **Purpose**: code review or QA | Code review | You want to test behaviour rather than read code |

## Target

| You want to review | Flag |
| --- | --- |
| A pull request | `12` |
| The branch you're on | none |
| Uncommitted work | `--uncommitted` (`--staged` for staged only) |
| One commit | `--commit <rev>` |
| Local commits | `--range <base>..<head>` |

A PR review has the most context: description, linked issues, review threads, and incremental re-reviews. Commits and ranges take their intent from commit messages; uncommitted work needs `--intent "<one line>"` for anything above Lite ([Getting started](getting-started.md#review-commits-a-range-or-uncommitted-work)).

## Level

| Level | What it does | Routing picks it for |
| --- | --- | --- |
| **Lite** | One pass over the diff, the PR's claims and its signals. No test plan, audit or revert check | Small changes in one workspace unit, with no risk path or shared code |
| **Standard** | Blind test plan, audit with revert check, claims check, an explanation focused on removed behaviour and shared-code impact, and app probes for untested high-risk cases | Most changes |
| **Deep** | Standard without the app probes, plus a per-hunk explanation by a stronger model, a nearby-bug search, and verification of every unproven claim | Risk paths (auth, migrations, payments…) and broad changes |

Pass at most one of `--lite`, `--standard` and `--deep`. A report suggests `--standard` or `--deep` when it finds a reason to. `run start` prints the level it picked and why; the thresholds are in [How it works](how-it-works.md#review-depth-and-budget).

## Code review or QA

| You want | Flag |
| --- | --- |
| Problems in the code, as PR-ready findings | none |
| What to test, whether it works, and a checklist | `--qa` |

QA plans test cases, probes the riskiest on a private copy of the app, and writes a checklist. It needs a `## Running the app` section in `.reviewkit/project.md`. See [QA mode](testing-a-change.md).

## Reviewing again

Reviewing a PR that already has a finished review covers only the new commits and rechecks earlier open findings. `--full` reviews the whole PR again. If there are no new commits, nothing starts, and ReviewKit tells you where your fixes are: push them, or review them with `--range` or `--uncommitted`. Commits, ranges and uncommitted work are always reviewed whole.
