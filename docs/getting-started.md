# Getting Started

Install ReviewKit, run your first review, and fit it to a repository.

## What you need

- **git** and **Node 22.13+** (ReviewKit stores its records with Node's built-in `node:sqlite`).
- **The `gh` CLI**, logged in (`gh auth login`).
- **Claude Code or Codex**, or both.
- A **JavaScript or TypeScript** repository whose `origin` is on GitHub. Other languages get a weaker review: no test is proven by the [revert check](revert-check.md).

`reviewkit doctor` checks all of this from inside a repository and says what to fix. It exits 1 when something would stop a review; `--json` prints the checks for scripts.

## Install

### Claude Code

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
```

The entry point is `/reviewkit:review`. The plugin puts `reviewkit` on the session's PATH.

### Codex

```bash
codex plugin marketplace add MBrunoS/reviewkit
```

Then install ReviewKit from the desktop app's Plugins directory. The entry point is `$review`. For local development, open a clone of this repository as a trusted project: `.agents/plugins/marketplace.json` points at it, and the app finds it after a restart.

On first use, the plugins check for Node, git and gh and create your settings. If the host asks permission for the setup command, allow it.

### Manual installation

For `reviewkit` in your own terminal (needed for `reviewkit init` and the TUI outside an agent session):

```bash
git clone git@github.com:MBrunoS/reviewkit.git ~/reviewkit
~/reviewkit/install.sh
```

It links `reviewkit` into a bin directory (default `~/.local/bin`) and the skills into your agents' directories; the entry point is then `/review` in Claude Code and `$review` in Codex. `--yes` reuses earlier answers, `--dry-run` previews.

Every installation shares `~/.config/reviewkit/settings.json` (or `$REVIEWKIT_CONFIG_DIR`, or `$XDG_CONFIG_HOME/reviewkit`).

## Review a PR

From inside the repository:

| Claude Code | Codex |
| --- | --- |
| `/reviewkit:review <N>` | `$review <N>` |

Or just ask: "review PR 12", "review this branch". With no number, it reviews the branch's open PR.

The agent starts `reviewkit review <N> --headless` and waits. A review takes a few minutes, runs no PR code, and writes a **draft** to `.review/pr-<N>/runs/<seq>/report.md`. `.review/` is added to `.git/info/exclude`, so `git status` stays clean.

Then:

1. **Read it.** `reviewkit report <run> --show` prints it; `reviewkit ui` browses it full screen ([The TUI](tui.md)). How to read it: [Reading the report](the-report.md).
2. **Finish it.** `reviewkit run finish <run>`, or `F` in the TUI. This records the findings and usage and writes the final report. A draft left alone for a week is finished at the next start or `reviewkit cleanup`.
3. **Act on it**, if you want: `reviewkit post <run>` shows the report as a PR comment and posts it only on your yes; `reviewkit issue` files follow-up drafts; `reviewkit manual` records manual check results.

`reviewkit run cancel <run>` abandons an unfinished run and keeps its work.

**Reviewing again** after new commits covers only those commits and rechecks open findings. `--full` reviews the whole PR again ([Choosing a review](choosing-a-review.md#reviewing-again)).

**Talk it through.** `reviewkit guide run <run>` prints a prompt that hands the review to Claude or Codex ([Discussing a review in your agent](your-agent.md)).

## Review commits, a range, or uncommitted work

The agent entry point reviews PRs only. For anything else, use the TUI (`reviewkit`, then `n`), or the command line:

```bash
reviewkit run start --commit <rev>                 # one commit
reviewkit run start --range <base>..<head>         # git log <base>..<head>
reviewkit run start --uncommitted --intent "Retry saves once"
reviewkit run drive <run>                          # run it with your own Claude Code or Codex
```

`run start` sets the run up and prints the `run drive` command that runs it. `run drive` keeps going if you close the terminal.

How these differ from a PR review:

- **Intent** comes from the commit messages, or for uncommitted work from `--intent` alone. Without `--intent`, uncommitted work only gets Lite.
- **Uncommitted work** is pinned in a snapshot commit (`refs/review/uncommitted-<sha12>`); your checkout and index aren't touched. `--staged` reviews only what is staged. There's no revert check, and report links point at the snapshot, so read the cited lines locally. `--replace-run <run>` reruns at another level on the same snapshot.
- **No** incremental reviews, `--full`, `--post`, headless reviews or `watch`.
- **Folders** are named by target (`.review/commit-<sha12>/`, `.review/range-<base12>-<head12>/`), and cleanup leaves them alone unless you run `reviewkit cleanup <key>` or `--all`.

## Run a review without a session

```bash
reviewkit review 123 --headless --host codex
reviewkit watch --label agent-review --author 'my-agent[bot]' --host codex
```

- `review --headless` reviews one PR and saves a draft `report.md` and `review.json`. It runs no tests, no app and no hand-off. A person still finishes it.
- `watch` makes one pass over open PRs whose label **or** author matches, reviews each new head once, and exits, so you can run it from cron.
- `--host claude|codex` picks the agent (default: Claude Code if it's on PATH). Both take `--lite`, `--standard`, `--deep`, `--ultra` and `--full`; `review` also takes `--head <sha>` to require a given PR head and `--json`.
- A new head of a PR a person has already finished reviewing gets an incremental review. Unconfirmed headless drafts are never the baseline.
- In CI and with `watch`, an API key is required ([Who pays](../README.md#who-pays-for-a-review)).

### GitHub Actions

The composite action runs a headless review on a trusted checkout, uploads `report.md` and `review.json`, and shows the report on the run's summary page (`summary: 'false'` turns that off). Use a read-only token, a dedicated API key, a pinned action revision, and keep the PR head out of the runner's checkout.

```yaml
name: Advisory PR review
on:
  workflow_dispatch:
    inputs:
      pr:
        description: Trusted pull request number
        required: true
        type: string
permissions:
  contents: read
  pull-requests: read
  issues: read
jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.repository.default_branch }}
          fetch-depth: 0
          persist-credentials: false
      - run: npm install --global @openai/codex
      - uses: MBrunoS/reviewkit/.github/actions/headless-review@<pinned-revision>
        with:
          pr: ${{ inputs.pr }}
          host: codex
        env:
          CODEX_API_KEY: ${{ secrets.CODEX_API_KEY }}
```

For Claude Code, install its CLI, set `host: claude` and pass `ANTHROPIC_API_KEY`. Pass the action's `head` input when the event knows the PR head.

Optional outputs, both off by default:

- `sarif: 'true'` uploads findings to code scanning (needs `security-events: write`). Findings are attached to the PR head, not the workflow's commit.
- `github-check: 'true'` adds an advisory check whose conclusion is always neutral (needs `checks: write`).

Fork PRs usually get read-only tokens: publish only from a trusted workflow, and never run untrusted PR code with write credentials. See [the adapter contract](review-spec.md#delivery-adapters).

## Declare a PR's expected paths

To have ReviewKit flag changes outside a PR's intended scope, list the paths in its description:

```markdown
## Expected paths

- `src/billing/**`
- `tests/billing/`
```

A changed file outside the list is a **Should fix**. Without a list, the report says scope wasn't checked ([Expected scope](review-spec.md#expected-scope)).

## Fit it to a repository (optional)

Any GitHub repository gets the full analysis with no setup. To teach ReviewKit about a repository, run **`reviewkit init`** in it. It starts Claude Code or Codex (or copies a prompt for you), which reads the repository and drafts two files, shown to you before anything is written:

- `.reviewkit/project.md`: conventions, test levels, [review rules](configuration.md#review-rules-and-organization-history), and how to run the app (which turns on probes and hand-off preparation).
- `.reviewkit/config.json`: which files are tests or generated, diff signals, test-runner overrides. `reviewkit check config` validates it.

It also offers [ReviewKit's PR template](pr-template.md) if the repository has none. Commit the files so the whole team shares them. See [Configuration](configuration.md).

## Update

Update the plugin through its host and start a new session; your settings are kept. For a manual installation, `git pull` in the clone.

## Uninstall

Remove the plugin through its host. For a manual installation:

```bash
~/reviewkit/install.sh --uninstall
```

Your `settings.json` is kept. To remove what reviews left in a repository (workspaces, review refs, temporary worktrees), first run `reviewkit cleanup --purge` there; add `--history` to also drop its finished reviews from the state database. To remove all of ReviewKit's data, delete its data folder (`$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`).
