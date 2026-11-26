# Choosing a review

> **Audience:** anyone about to ask for a review who wants to know which one to ask for. It covers the three choices: what to review, how deep, and whether you want a code review or QA. Most of the time you don't choose: ask the agent in your own words and it picks.

A review has three choices. Each has a default, so `/reviewkit:review` (or `$review` in Codex) with nothing else does something sensible:

| Choice | Default | Change it when |
| --- | --- | --- |
| **Target**: what to review | The branch's open PR, else your uncommitted work, else the branch's commits since the default branch | You mean a different PR, one commit, a range, or only what you staged |
| **Level**: how deep | Picked from the change's size and risk | You want a quick look, or more than the route gave you |
| **Purpose**: code review or QA | A code review | You test changes rather than read code |

In a terminal, `reviewkit run start --help` lists the same flags in these groups, and `reviewkit ui` (Start a review on its Home, or `n`) walks through them with the level routing picks and each level's estimate, ending on the `run start` command it runs. Once a review has finished, `reviewkit ui` browses it there ([tui.md](tui.md)).

## Target

| You want to review | Ask, for example | Flag |
| --- | --- | --- |
| A pull request | "review PR 12" | `12` |
| The branch you're on | "review this branch" | none |
| Work you haven't committed | "review my changes before I commit" | `--uncommitted`; `--staged` for only what's staged |
| One commit | "review commit abc123" | `--commit <rev>` |
| Local commits, before a PR exists or before you push | "review the last 3 commits" | `--range <base>..<head>` |

A PR review gets the most context: the description, linked issues, the PR's review threads and incremental re-reviews. A commit or range takes its intent from the commit messages only. Uncommitted work has no intent unless you give one with `--intent "<one line>"`, and without it only Lite runs. [Getting started](getting-started.md#review-a-commit-or-a-range) lists what else differs for each.

## Level

| Level | What it does | Routing picks it for | Ask for it yourself when |
| --- | --- | --- | --- |
| **Lite** | One pass over the diff, the PR's claims and its signals. No test plan, audit or revert check | Small changes within one workspace unit that touch no risk path or shared code | You want a quick look, or a pre-push check |
| **Standard** | The blind test plan, the audit with the revert check, the claims check, and an explanation aimed at removed behaviour and shared-code impact | Most changes | A Lite report suggests `--standard` |
| **Deep** | Standard, plus a per-hunk explanation by a stronger model, a search for nearby bugs, running the app for untested high-risk cases, and verification of every unproven claim | Risky changes (risk paths such as auth, migrations and payments) and broad ones | A Standard report suggests `--deep`, or you're unsure about a change routing called ordinary |
| **Ultra** | Deep with its own budget, an estimate you confirm before it starts, and optional extras such as the diff-scoped mutation check | Never | The change is high-stakes and the cost is worth it |

Pass at most one of `--lite`, `--standard`, `--deep` and `--ultra`. What counts as small, broad or risky, and the exact thresholds, are in [How it works](how-it-works.md#review-depth-and-budget). `run start` prints the level it picked and why, before any work starts.

## Code review or QA

| You want | Ask, for example | Flag |
| --- | --- | --- |
| Problems in the code: findings ready to paste as PR comments | "review PR 42" | none |
| What to test, whether it works, and a checklist for what only a person can check | "QA PR 42", "what should I test?" | `--qa` |

QA mode doesn't read the code for problems. It plans test cases, tries the riskiest ones on a private copy of the app, and writes a QA report. It needs a `## Running the app` section in `.reviewkit/project.md`, always tests the whole change, and runs at Standard, or Deep with `--deep`. See [QA mode](testing-a-change.md).

## Reviewing again

Asking for a review of a PR that already has a finished review covers only the commits since then, and rechecks the earlier review's open findings. Ask for a full review, or pass `--full`, to review the whole PR again. If you haven't pushed your fixes yet, nothing starts, and it says how to review them: push them, or review local commits with `--range` or uncommitted changes with `--uncommitted`. In a session, a level flag at a head that was already reviewed also reviews it in full. Headless reviews don't do this. Commits, ranges and uncommitted work are always reviewed whole.

## Without a session

`reviewkit review <N> --headless` reviews one PR from a script or CI, and `reviewkit watch` reviews new heads of PRs that match a label or author. Both save an advisory draft that a person finishes later. They take the same level flags. See [Getting started](getting-started.md#run-an-advisory-review-without-an-interactive-session).
