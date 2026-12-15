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

The Claude Code and Codex plugins give your agent the `reviewkit` skill without a terminal install, for discussing reviews only. Reviews still start in the terminal UI, which needs the install above.

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
```

In Codex, run `codex plugin marketplace add MBrunoS/reviewkit`, then install ReviewKit from the desktop app's Plugins directory. For local development, open a clone of this repository as a trusted project: `.agents/plugins/marketplace.json` points at it, and the app finds it after a restart.

## Review a PR

From inside the repository, run `reviewkit` and press `n`, or from the command line:

```bash
reviewkit run start <N>         # set the review up
reviewkit run drive <run>       # run it with your own Claude Code or Codex
```

A review takes a few minutes, runs no PR code except the [revert check](revert-check.md) (asked once per repository), and writes a **draft** to `.review/pr-<N>/runs/<seq>/report.md`. `.review/` is added to `.git/info/exclude`, so `git status` stays clean.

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

`reviewkit doctor` and the terminal UI's Home say when a newer release is out (they ask GitHub at most once a day). Then:

```bash
reviewkit update
```

It moves `~/.reviewkit` to the newest release and re-runs the installer with your last answers. It waits while a review is running, so no review switches versions halfway. `reviewkit update --check` only says whether there is a newer release.

Running the install line again does the same:

```bash
curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
```

Either way, links and copied skills match the new version, and your settings are kept. To install a particular release, set `REVIEWKIT_REF` (for example `REVIEWKIT_REF=v0.3.0`) before `bash`.

If you installed from a clone of your own (the old `git clone … ~/reviewkit` instructions), either keep it and run `git pull` then `./install.sh --yes` there, or run the install line once: it moves your links to `~/.reviewkit`, and you can delete the old clone.

Update the plugins through their host and start a new session.

## Uninstall

Remove the plugin through its host. For a manual installation:

```bash
~/.reviewkit/install.sh --uninstall
rm -rf ~/.reviewkit
```

Your `settings.json` is kept. To remove what reviews left in a repository (workspaces, review refs, temporary worktrees), first run `reviewkit cleanup --purge` there; add `--history` to also drop its finished reviews from the state database. To remove all of ReviewKit's data, delete its data folder (`$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`).
