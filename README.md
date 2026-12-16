# ReviewKit

**Smart code review: scripts check, AI judges.** Your tokens and attention go where they matter.

ReviewKit runs the PR's tests, picks the review depth and checks the evidence with plain code, and keeps your own Claude Code or Codex for the questions that need judgment. You start a review in its terminal UI and get a short report: where to look closely, what is wrong or unproven, what it did not check, and what you still need to test by hand. It is advisory: it never approves, merges, comments or files anything without your yes.

It works on **JavaScript and TypeScript repositories** hosted on GitHub.

## Why it is built this way

Some AI review tools run many agents and keep the findings several of them agree on. ReviewKit splits the work differently: code does what code can do, and the agent gets the judgment calls.

- **Code gathers the facts.** It reads the diff, lists removed behaviour and callers, and picks Lite, Standard or Deep from the change's size and its risk paths (auth, migrations, payments). The TUI shows an input-token estimate per level before it starts, a rough guess until you have history. You can override the level.
- **Code runs the tests.** A PR's own tests were written by its author, so they test what the author thought of. A planner writes the test plan from the PR's intent and source diff **without reading the PR's tests**, an auditor maps the tests to that plan, and the **revert check** reruns the PR's changed tests with the change taken away to show which ones depend on it. The revert check runs on your machine and uses no agent tokens. It needs a JS/TS test runner and your OK for the repository, and it runs the PR's code with no sandbox.
- **Code checks the agent.** A Blocker needs proof, removed behaviour needs a finding, and a file marked safe to skip needs evidence. The report is checked against these rules before you see it.
- **The agent judges.** It plans the tests, explains what the diff does, audits, and writes the findings. Each stage runs once, and a different model re-checks findings that lack proof. Nothing counts because several agents agree.
- **Bounded.** Optional work (the search for nearby bugs, probing a running app) has limits and an optional token budget. What a limit cuts is listed as not checked. Re-running after new commits reviews only those commits, unless the PR was rebased.
- **Measured.** `reviewkit compare` shows tokens per stage for any two reviews (time per stage with `--json`).

Around that core, other stages explain the diff against what the PR says it does, check what behaviour it removed, and look for older bugs nearby. Everything ends in one report. See [How it works](docs/how-it-works.md) and [Budgets](docs/budgets.md).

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

- **A manual testing checklist** for what only a person can check, with steps and expected results.

See [Reading the report](docs/the-report.md).

## How deep it goes

ReviewKit picks a level from the size and risk of the change; you can override it with a flag.

| Level | When | What runs |
| --- | --- | --- |
| **Lite** | Small, low-risk changes | One pass over the diff |
| **Standard** | Most changes | Blind test plan, audit with revert check, claims check |
| **Deep** | Risk paths (auth, migrations, payments…) or broad changes | Standard plus per-hunk explanation, nearby-bug search, verification of every unproven claim |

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
