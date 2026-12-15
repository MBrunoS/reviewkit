# Getting Started

Install ReviewKit, run your first review, and fit it to a repository.

## What you need

- **git** and **Node 22.13+** (ReviewKit stores its records with Node's built-in `node:sqlite`).
- **The `gh` CLI**, logged in (`gh auth login`).
- **Claude Code or Codex**, or both.
- A **JavaScript or TypeScript** repository whose `origin` is on GitHub. Other languages get a weaker review: no test is proven by the [revert check](revert-check.md).

`reviewkit doctor` checks all of this from inside a repository and says what to fix. It exits 1 when something would stop a review; `--json` prints the checks for scripts.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
```

It fetches ReviewKit into `~/.reviewkit` (or `$REVIEWKIT_HOME`), checks out the newest release and runs the installer. It links `reviewkit` into a bin directory (default `~/.local/bin`) and the skills into your agents' directories, including the `reviewkit` skill your agent uses to discuss a review. `--yes` reuses earlier answers, `--dry-run` previews.

Every installation shares `~/.config/reviewkit/settings.json` (or `$REVIEWKIT_CONFIG_DIR`, or `$XDG_CONFIG_HOME/reviewkit`).

### The plugins (optional)

The Claude Code and Codex plugins ship the `reviewkit` skill, for discussing reviews only; reviews still start in the terminal UI, which needs the install above. In Claude Code: `/plugin marketplace add MBrunoS/reviewkit`, then `/plugin install reviewkit@reviewkit`. In Codex: `codex plugin marketplace add MBrunoS/reviewkit`, then install it from the Plugins directory.

## Review a PR

From inside the repository, run `reviewkit` and press `n`, or from the command line:

```bash
reviewkit run start <N>         # set the review up
reviewkit run drive <run>       # run it with your own Claude Code or Codex
```

A review takes a few minutes and writes a **draft** to `.review/pr-<N>/runs/<seq>/report.md`. `.review/` is added to `.git/info/exclude`, so `git status` stays clean.

A review **runs the PR's code**: its revert check installs the dependencies and runs the changed tests, and Standard and QA also start its app. The first review in a repository asks once. Do this only for PRs you'd check out and test yourself ([Safety](running-the-app.md#safety)).

Then:

1. **Read it** in the TUI, or with `reviewkit report <run> --show`. How to read it: [Reading the report](the-report.md).
2. **Finish it.** `F` in the TUI, or `reviewkit run finish <run>`. This records the findings and usage and writes the final report. A draft left alone for a week is finished at the next start or `reviewkit cleanup`.
3. **Act on it**, if you want: `reviewkit post <run>` shows the report as a PR comment and posts it only on your yes; `reviewkit issue` files follow-up drafts; `reviewkit manual` records manual check results.

`reviewkit run cancel <run>` abandons an unfinished run and keeps its work.

**Reviewing again** after new commits covers only those commits and rechecks open findings. `--full` reviews the whole PR again ([Choosing a review](choosing-a-review.md#reviewing-again)).

**Talk it through.** Press `a` in the TUI, or run `reviewkit guide run <run>`: it prints a prompt that hands the review to Claude or Codex ([Discussing a review in your agent](your-agent.md)).

## Review commits, a range, or uncommitted work

Use the TUI (`reviewkit`, then `n`), or the command line:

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
- **No** incremental reviews, `--full` or `--post`.
- **Folders** are named by target (`.review/commit-<sha12>/`, `.review/range-<base12>-<head12>/`), and cleanup leaves them alone unless you run `reviewkit cleanup <key>` or `--all`.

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

`reviewkit doctor` and the terminal UI's Home say when a newer release is out (checked at most once a day). Then run:

```bash
reviewkit update
```

It moves `~/.reviewkit` to the newest release and re-runs the installer with your last answers, waiting while a review is running. `reviewkit update --check` only says whether there is a newer release. Running the install line again does the same. Your settings are kept. To pin a release, set `REVIEWKIT_REF` (for example `REVIEWKIT_REF=v0.3.0`) before `bash`. Update the plugins through their host.

## Uninstall

Remove the plugins through their host. Then:

```bash
~/.reviewkit/install.sh --uninstall
rm -rf ~/.reviewkit
```

Your `settings.json` is kept. To remove what reviews left in a repository (workspaces, review refs, temporary worktrees), first run `reviewkit cleanup --purge` there; add `--history` to also drop its finished reviews from the state database. To remove all of ReviewKit's data, delete its data folder (`$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`).
