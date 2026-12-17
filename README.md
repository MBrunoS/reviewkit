```text
╭──────────╮
│ ─── ──   │   ReviewKit
│ ━━━━━━ ◆ │   Smart code review:
│ ──  ───  │   scripts check, AI judges
╰──────────╯
```

**Your tokens and attention go where they matter.**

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

Around that core, other stages explain the diff against what the PR says it does, check what behaviour it removed, and look for older bugs nearby. Everything ends in one report. See [How it works](docs/how-it-works.md).

## Quick start

You need git, Node 22.13+, the [`gh` CLI](https://cli.github.com/) logged in, and Claude Code or Codex.

```bash
curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
cd your-repository
reviewkit init
reviewkit
```

Install once. In each repository, `reviewkit init` sets it up once, and `reviewkit` opens the terminal UI.

`reviewkit init` starts your Claude Code or Codex to draft `.reviewkit/` notes (your conventions, risk paths, how to run the app), and shows them to you before anything is written. Reviews work without it, but with it they know your repository. Commit the notes so your team shares them.

`reviewkit` opens the terminal UI: press `n` to start a review, follow it and read the report. Press `a` on a review to hand it to your agent and talk it through. `reviewkit update` updates; `reviewkit doctor` checks your setup. See [Getting started](docs/getting-started.md).

## What a review gives you

- **A verdict line**: nothing blocks, some asks before approving, or recommend requesting changes.
- **A reading guide**: every changed file under *Read closely*, *Skim* or *Safe to skip*, with the evidence.
- **Findings**, each ready to paste as a PR comment: **Blocker** (proven wrong or unsafe: request changes), **Should fix** (not proven right: ask before approving), **Test improvement** (the author's call) and **Follow-up** (file it separately).
- **A manual testing checklist** for what only a person can check. `h` on the Test step in the TUI gets the app running with test data for it.

See [The report](docs/the-report.md).

| Level | When | What runs |
| --- | --- | --- |
| **Lite** | Small, low-risk changes | One pass over the diff |
| **Standard** | Most changes | Blind test plan, audit with revert check, claims check, and probes of untested high-risk cases on a running copy of the app (when your notes say how to run it) |
| **Deep** | Risk paths (auth, migrations, payments…) or broad changes | Standard minus the app probes, plus per-hunk explanation, nearby-bug search, verification of every unproven claim |

ReviewKit picks a level from the size and risk of the change; a flag overrides it. A second review after new commits covers only those.

## A review runs the PR's code

To tell whether a test proves anything, a review installs the PR's dependencies and runs its changed tests, and at Standard starts its app. That runs the PR's code **as you, with no sandbox**: it can read your home folder and use the network. It is the trust you give a branch you check out and test, so use ReviewKit on your own and your colleagues' PRs, not strangers'. The first review in a repository asks once, and nothing runs in CI. Details: [Running the app](docs/running-the-app.md#safety).

## Good to know

- **Who pays.** A review starts your installed `claude` or `codex` CLI, which bills your signed-in plan or, if one is set, your API key (`ANTHROPIC_API_KEY`, `CODEX_API_KEY` or `OPENAI_API_KEY`); `reviewkit doctor` says which. Check your provider's terms before using a plan with third-party tools. On a plan, the TUI asks before starting a fourth review at once on the same host (`planReviews`).
- **Setup is recommended, not required.** Without `reviewkit init` a review still runs, but it doesn't know your conventions, risk paths or how to run your app ([Configuration](docs/configuration.md)).
- **Limits.** The revert check runs vitest, jest, node:test, mocha, bun test, or any runner that writes JUnit XML. In other languages a review still plans, explains and audits, but no test is proven by revert.

## Documentation

`reviewkit help` lists every command. The [documentation index](docs/README.md) lists every doc in reading order; start with [Getting started](docs/getting-started.md).

## License and contributing

ReviewKit is open source under the [Apache License 2.0](LICENSE), copyright 2026 Maurício Bruno da Silva. See [Contributing](CONTRIBUTING.md) before you open a pull request, and [Security](SECURITY.md) to report a vulnerability.
