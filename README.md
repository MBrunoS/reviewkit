# ReviewKit

ReviewKit helps a person review a pull request. You run one command in Claude Code or Codex; an agent studies the change and hands you a short report: where to look closely, what is wrong or unproven, and what you still need to test by hand. It is advisory: it never approves, merges, comments or files anything without your yes.

It works on **JavaScript and TypeScript repositories** hosted on GitHub.

## The idea

A PR's own tests were written by its author, so they test what the author thought of. A reviewer who reads them first tends to miss the same cases. ReviewKit splits the review in two:

1. **What should be tested?** A planner writes a test plan from the PR's intent and its source diff, **without reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan, and the **revert check** reruns them with the change taken away to prove they actually depend on it.

Around that core, other stages explain the diff against what the PR says it does, check what behaviour it removed, and look for older bugs nearby. Everything ends in one report. See [How it works](docs/how-it-works.md).

## Quick start

You need git, Node 22.13+, the [`gh` CLI](https://cli.github.com/) logged in, and Claude Code or Codex.

**Claude Code:**

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
/reviewkit:review 123
```

**Codex:** run `codex plugin marketplace add MBrunoS/reviewkit`, install ReviewKit from the desktop app's Plugins directory, then use `$review 123`.

To use `reviewkit` in your own terminal, see [Manual installation](docs/getting-started.md#manual-installation).

You don't have to remember commands: ask in your own words ("review PR 123", "I fixed it, check again") and the agent picks the right one.

## What a review gives you

The review writes a **draft report**. Read it, then finish it with `reviewkit run finish <run>` (or `F` in the terminal UI). The report has:

- **A verdict line**: nothing blocks, some asks before approving, or recommend requesting changes.
- **A reading guide**: every changed file under *Read closely*, *Skim* or *Safe to skip*, with the evidence for each.
- **Findings** in four categories, each ready to paste as a PR comment:

  | Category | Means | You |
  | --- | --- | --- |
  | Blocker | Proven wrong or unsafe | Request changes |
  | Should fix | Not proven right | Ask before approving |
  | Test improvement | Covered, but could be stronger | Author's call |
  | Follow-up | Real, but not this PR's job | File separately |

- **A manual testing checklist** for what only a person can check, with steps and expected results.

See [Reading the report](docs/the-report.md).

## How deep it goes

ReviewKit picks a level from the size and risk of the change; you can override it with a flag.

| Level | When | What runs |
| --- | --- | --- |
| **Lite** | Small, low-risk changes | One pass over the diff |
| **Standard** | Most changes | Blind test plan, audit with revert check, claims check |
| **Deep** | Risk paths (auth, migrations, payments…) or broad changes | Standard plus per-hunk explanation, nearby-bug search, verification of every unproven claim |
| **Ultra** | Never picked for you | Deep with its own budget and optional extra checks |

Run it again after new commits and it reviews only those (`--full` reviews everything). See [Choosing a review](docs/choosing-a-review.md).

## Beyond the first review

- **Terminal UI.** `reviewkit` (or `reviewkit ui`) starts, follows and browses reviews, including commits, ranges and uncommitted work. See [the TUI](docs/tui.md).
- **Set up a repository** (optional). `reviewkit init` drafts `.reviewkit/` notes and config so reviews know your conventions and how to run your app. See [Configuration](docs/configuration.md).
- **Check your setup.** `reviewkit doctor` says what would stop a review and how to fix it.
- **Without a session.** `reviewkit review 123 --headless` and `reviewkit watch` run reviews from scripts or CI. See [Getting started](docs/getting-started.md#run-a-review-without-a-session).
- **Discuss it with your agent.** `reviewkit guide run <run>` prints a prompt that hands a finished review to Claude or Codex. See [Discussing a review](docs/your-agent.md).

`reviewkit help` lists every command.

### Who pays for a review

A review ReviewKit runs itself starts your installed `claude` or `codex` CLI, which bills your signed-in plan or, if one is set, your API key (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` or `OPENAI_API_KEY`). `reviewkit doctor` says which. Unattended runs (CI, `watch`) require an API key; check your provider's terms before using a plan with third-party tools. On a plan, the TUI asks before starting a fourth review at once on the same host (`planReviews` in [your settings](docs/configuration.md#your-settings)).

### Limits

The revert check runs JS/TS test runners (vitest, jest, node:test, mocha, bun test, or any runner that writes JUnit XML). In other languages a review still plans, explains and audits, but no test is proven by revert.

## Documentation

The [documentation index](docs/README.md) lists every doc in reading order. Start with [Getting started](docs/getting-started.md). [Architecture](docs/architecture.md) and [Development](docs/development.md) are for working on ReviewKit itself.
