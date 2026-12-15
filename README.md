# ReviewKit

ReviewKit helps a person review a pull request. You start a review in its terminal UI; your own Claude Code or Codex studies the change and hands you a short report: where to look closely, what is wrong or unproven, and what you still need to test by hand. It is advisory: it never approves, merges, comments or files anything without your yes.

It works on **JavaScript and TypeScript repositories** hosted on GitHub.

## The idea

A PR's own tests were written by its author, so they test what the author thought of. A reviewer who reads them first tends to miss the same cases. ReviewKit splits the review in two:

1. **What should be tested?** A planner writes a test plan from the PR's intent and its source diff, **without reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan, and the **revert check** reruns them with the change taken away to prove they actually depend on it.

Around that core, other stages explain the diff against what the PR says it does, check what behaviour it removed, and look for older bugs nearby. Everything ends in one report. See [How it works](docs/how-it-works.md).

## Quick start

You need git, Node 22.13+, the [`gh` CLI](https://cli.github.com/) logged in, and Claude Code or Codex.

```bash
curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
cd your-repository
reviewkit
```

`reviewkit update` (or the same line again) updates to the newest release; `reviewkit doctor` and the TUI say when one is out.

`reviewkit` opens the terminal UI: press `n` to start a review, follow it, read the report and finish it there. Press `a` on a review to hand it to your agent and talk it through. See [Getting started](docs/getting-started.md).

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

- **A manual testing checklist** for what only a person can check, with steps and expected results. `H` in the terminal UI gets the app running with test data for it.

See [Reading the report](docs/the-report.md).

### A review runs the PR's code

To tell whether a test proves anything, a review installs the PR's dependencies and runs its changed tests, and at Standard starts its app. That runs the PR's code **as you, with no sandbox**: it can read your home folder and use the network. It is the trust you give a branch you check out and test, so use ReviewKit on your own and your colleagues' PRs, not strangers'. The first review in a repository asks once; the answer is kept in your config folder. Nothing runs in CI. Details: [Running the app](docs/running-the-app.md#safety).

## How deep it goes

ReviewKit picks a level from the size and risk of the change; you can override it with a flag.

| Level | When | What runs |
| --- | --- | --- |
| **Lite** | Small, low-risk changes | One pass over the diff |
| **Standard** | Most changes | Blind test plan, audit with revert check, claims check, and probes of untested high-risk cases on a running copy of the app (when your notes say how to run it) |
| **Deep** | Risk paths (auth, migrations, payments…) or broad changes | Standard minus the app probes, plus per-hunk explanation, nearby-bug search, verification of every unproven claim |

Run it again after new commits and it reviews only those (`--full` reviews everything). See [Choosing a review](docs/choosing-a-review.md).

## Beyond the first review

- **Commits, ranges and uncommitted work.** The TUI reviews those too. See [the TUI](docs/tui.md).
- **Set up a repository** (optional). `reviewkit init` drafts `.reviewkit/` notes and config so reviews know your conventions and how to run your app. See [Configuration](docs/configuration.md).
- **Check your setup.** `reviewkit doctor` says what would stop a review and how to fix it.
- **From a terminal.** `reviewkit run start 123` sets a review up and `reviewkit run drive <run>` runs it with your own Claude Code or Codex. See [Getting started](docs/getting-started.md).
- **Discuss it with your agent.** `reviewkit guide run <run>` prints a prompt that hands a finished review to Claude or Codex. See [Discussing a review](docs/your-agent.md).

`reviewkit help` lists every command.

### Who pays for a review

A review ReviewKit runs itself starts your installed `claude` or `codex` CLI, which bills your signed-in plan or, if one is set, your API key (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` or `OPENAI_API_KEY`). `reviewkit doctor` says which. Runs in CI require an API key; check your provider's terms before using a plan with third-party tools. On a plan, the TUI asks before starting a fourth review at once on the same host (`planReviews` in [your settings](docs/configuration.md#your-settings)).

### Limits

The revert check runs JS/TS test runners (vitest, jest, node:test, mocha, bun test, or any runner that writes JUnit XML). In other languages a review still plans, explains and audits, but no test is proven by revert.

## Documentation

The [documentation index](docs/README.md) lists every doc in reading order. Start with [Getting started](docs/getting-started.md). [Architecture](docs/architecture.md) and [Development](docs/development.md) are for working on ReviewKit itself.
