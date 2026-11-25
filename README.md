# ReviewKit

ReviewKit supports three parts of a reviewer’s work: **where to focus**, **the review itself**, and **manual testing**. It provides AI-assisted PR review for Claude Code and Codex, for **JavaScript and TypeScript repositories**. Run `/review <N>` in a repository, and an agent:

1. plans the tests the change needs, **without reading the PR's own tests**;
2. explains every part of the diff against the PR's stated intent, and checks its claims;
3. accounts for the behaviour the PR removed;
4. proves whether the PR's tests actually fail when the change is reverted;
5. turns pre-existing bugs it finds nearby into issue drafts;
6. writes one short report, with every finding ready to paste as a PR comment.

Every regular report starts with a scripted **reading guide**: Read closely, Skim, and Safe to skip, with a location and evidence for each changed file. Findings, risk paths, removed behaviour that explain hasn't accounted for, and unresolved risks take priority; a line edited in place is not a removal. Unknown coverage means Skim; tests alone never make a whole source file safe to skip.

Whenever a person still needs to check something, the report writes and links a **manual testing checklist** with starting states, exact steps, expected results and a broken-condition check. It works without app notes, including Lite reviews, and survives cleanup at finish.

Optional preparation has three levels: a pinned **worktree** with dependencies and a startup command, **seeded** starting data, or a **running** isolated app. The reviewer chooses the level. Running needs verified isolation and startup instructions; execute probes still require the project's Running the app notes. A hand-off that discovers a working setup offers to save it for future reviews.

See [Running the app](docs/running-the-app.md).

It's advisory: it never approves, merges, comments or files anything without your yes.

Review cost follows the change. A small change within one workspace unit with no risk or shared path (up to 3 distinct changes) gets a **Lite** review: one pass in your agent over the diff, the PR's claims and its signals, with no plan, audit, revert check or other stages. Most PRs get **Standard**: the blind plan, audit, revert check and claims check, with an explanation targeted at removed behaviour, claims, signals and shared-code impact, and execute only for an untested high-risk case. Risk paths such as auth, migrations and payments, and changes with 16 or more distinct changes, get **Deep**: a stronger explainer of every hunk, nearby search, execute and verification of every unproven claim. **Ultra** is never picked for you. It adds confirmation and can run the [diff-scoped mutation check](docs/revert-check.md#diff-scoped-mutation-check). A rename across many files counts as one change, unless it crosses a boundary such as an export or a config key. Override with `--lite`, `--standard`, `--deep` or `--ultra`. See [How it works](docs/how-it-works.md#review-depth-and-budget).

## Quick start

In Claude Code:

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
/reviewkit:review 123
```

Plugin skills are namespaced in Claude Code. `/reviewkit:review-pr` remains an alias.

You don't need the commands: ask the agent in your own words ("review PR 123", "review my changes before I commit", "I fixed it, check again") and it picks the right one.

In Codex, add this repository as a marketplace (`codex plugin marketplace add MBrunoS/reviewkit`) and install ReviewKit from the desktop app's Plugins directory. Use `$review 123` in a repository. See [Getting started](docs/getting-started.md) for local marketplace setup and the manual installation.

The same entry point does the rest:

| In the agent | What it does |
| --- | --- |
| `/reviewkit:review 123` | Review PR 123. Add `--lite`, `--standard`, `--deep` or `--ultra` to pick the level. Run it again after new commits to review only those, or with `--full` to review it all again |
| `/reviewkit:review 123 --finish` | Merge your hand-off results into the final report. Add `--post` to offer posting it as a PR comment |
| `/reviewkit:review init` | Draft `.reviewkit/` notes and config for this repository, and offer a PR template |
| `/reviewkit:review settings` | Show or change models and which optional stages run |
| `/reviewkit:review cost 123` | Tokens the review used, per stage and model |
| `/reviewkit:review clean` | Remove review workspaces |

In Codex, use `$review` in place of `/reviewkit:review`; with Manual installation, `/review`. Manual installation also puts `reviewkit` in your terminal. `reviewkit help` lists its commands: `doctor` (is this machine and repository ready for a review, and what to fix), `status` (your reviews; `--verbose` for usage and outcomes, `--open` for an analytics page), `review --headless` and `watch` (reviews without a session, for scripts and CI), and a few more.

You need git, Node 22.13+, and the `gh` CLI logged in.

Reviews work on any PR description. ReviewKit also ships an optional [PR template](docs/pr-template.md) that asks authors for what the review can't get from the diff: the intent, the decisions behind it, where they were unsure, and what they ran. `review init` offers to add it.

**JavaScript and TypeScript only, for now.** The revert check runs JS/TS test runners (vitest, jest, node:test, mocha, bun test, or any that writes JUnit XML), and the defaults assume a Node project. In a repository in another language, a review still plans, explains and audits, but no test is proven by revert, so the report is weaker.

## Documentation

| | |
| --- | --- |
| [Getting started](docs/getting-started.md) | Installing, your first review, tailoring a repository, updating |
| [How it works](docs/how-it-works.md) | The idea, the two phases, each stage, and the rules behind the findings |
| [Reading the report](docs/the-report.md) | The verdict line, the finding categories, every section |
| [QA mode](docs/testing-a-change.md) | Testing a change without a code review: planned cases, probes on the running app, a checklist |
| [The revert check](docs/revert-check.md) | How a test is proven to depend on the change |
| [Budgets and evidence reuse](docs/budgets.md) | Investigation limits, the soft token budget, and how stages reuse what they found |
| [The PR template](docs/pr-template.md) | An optional template that asks authors for what the diff can't show: intent, decisions, uncertainty, evidence |
| [Configuration](docs/configuration.md) | Your settings, a project's `.reviewkit/` files, `review init`, `check config` |
| [Running the app](docs/running-the-app.md) | Execute and the hand-off: probing the PR running locally, and a prepared app for your manual checks |
| [Architecture](docs/architecture.md) | The pieces, the workspace, the installer, isolation and cleanup |
| [Development](docs/development.md) | Tests, changing a skill, reporting a miss, known gaps |


`review.json` is a complete v0.7 review: `reviewkit render review.json` produces the same Markdown without the database. `reviewkit closeout <run>` prints the fixed verdict, asks and report location. `reviewkit export <run> --sarif` supplies code scanning; optional neutral-check and pending-review adapters share the same source. See [the review contract](docs/review-spec.md#complete-review-content-v07).
