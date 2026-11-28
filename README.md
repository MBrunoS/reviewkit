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

Review cost follows the change: small changes get a one-pass **Lite** review, most get **Standard**, and risky or broad ones get **Deep**. **Ultra** is never picked for you. [Choosing a review](docs/choosing-a-review.md) says which target, level and purpose fits a change, and what routing picks on its own.

## Quick start

In Claude Code:

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
/reviewkit:review 123
```

Plugin skills are namespaced in Claude Code.

You don't need the commands: ask the agent in your own words ("review PR 123", "I fixed it, check again") and it picks the right one. The agent starts the review (`reviewkit review 123 --headless`) and ReviewKit runs it; the agent doesn't coordinate it. For now that reviews PRs only: commits, ranges and uncommitted work, and QA, can't run until ReviewKit runs them itself from the TUI ([#161](https://github.com/MBrunoS/reviewkit/issues/161)).

In Codex, add this repository as a marketplace (`codex plugin marketplace add MBrunoS/reviewkit`) and install ReviewKit from the desktop app's Plugins directory. Use `$review 123` in a repository. See [Getting started](docs/getting-started.md) for local marketplace setup and the manual installation.

The same entry point does the rest:

| In the agent | What it does |
| --- | --- |
| `/reviewkit:review 123` | Review PR 123. Add `--lite`, `--standard`, `--deep` or `--ultra` to pick the level. Run it again after new commits to review only those, or with `--full` to review it all again. The draft waits for you to read it: `reviewkit run finish <run>`, or F in `reviewkit`, finishes it |
| `/reviewkit:review settings` | Show or change models and which optional stages run |
| `/reviewkit:review cost 123` | Tokens the review used, per stage and model |
| `/reviewkit:review clean` | Remove review workspaces |

In Codex, use `$review` in place of `/reviewkit:review`; with Manual installation, `/review`.

To set ReviewKit up for a repository (optional, once), run `reviewkit init` in it, in a terminal. It starts your agent to draft `.reviewkit/` notes and config, and offer a PR template, or copies the prompt for you to paste into one. `reviewkit` is in your terminal with [Manual installation](docs/getting-started.md#manual-installation).

In a terminal, `reviewkit help` lists the commands a person types: `ui` (the terminal UI: start, follow and read reviews, with this repository's history, your settings and `doctor` a key away; plain `reviewkit` in a terminal opens it), `init` (sets up this repository), `doctor` (is this machine and repository ready for a review, and what to fix), `status` (your reviews; `--verbose` for usage and outcomes, `--json` and `--csv` to export them), `review --headless` and `watch` (reviews without a session, for scripts and CI), and a few more. `reviewkit help agent` lists the plumbing the review skills run for you.

You need git, Node 22.13+, and the `gh` CLI logged in.

Reviews work on any PR description. ReviewKit also ships an optional [PR template](docs/pr-template.md) that asks authors for what the review can't get from the diff: the intent, the decisions behind it, where they were unsure, and what they ran. `reviewkit init` offers to add it.

**JavaScript and TypeScript only, for now.** The revert check runs JS/TS test runners (vitest, jest, node:test, mocha, bun test, or any that writes JUnit XML), and the defaults assume a Node project. In a repository in another language, a review still plans, explains and audits, but no test is proven by revert, so the report is weaker.

## Documentation

The [documentation index](docs/README.md) lists every doc, in reading order. Start with [Getting started](docs/getting-started.md), then [Choosing a review](docs/choosing-a-review.md) and [Reading the report](docs/the-report.md). [Architecture](docs/architecture.md) and [Development](docs/development.md) are for working on ReviewKit itself.

A code review's `review.json` is a complete v0.7 review (a QA run's is v0.8). For scripts and integrations, `reviewkit render review.json` produces the same Markdown without the database, and `reviewkit closeout <run>` prints the fixed verdict, asks and report location; `reviewkit help agent` lists these with the rest of the plumbing. `reviewkit export <run> --sarif` supplies code scanning; optional neutral-check and pending-review adapters share the same source. See [the review contract](docs/review-spec.md#complete-review-content-v07).
