# Getting Started

Install ReviewKit, run a review, and fit it to a repository.

## What you need

- **git** and **Node 22.13+**.
- The **`gh` CLI**, logged in (`gh auth login`).
- **Claude Code or Codex**, or both.
- A **JavaScript or TypeScript** repository whose `origin` is on GitHub. Other languages get a weaker review: no test is proven by the [revert check](revert-check.md).

`reviewkit doctor` checks all of this from inside a repository and says what to fix.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash
```

It fetches ReviewKit into `~/.reviewkit` (or `$REVIEWKIT_HOME`) at the newest release and links `reviewkit` into `~/.local/bin`, plus the `reviewkit` skill your agent uses to discuss a review. `--yes` reuses earlier answers, `--dry-run` previews. Settings live in `~/.config/reviewkit/settings.json`.

The Claude Code and Codex plugins ship the same skill, for discussing reviews only (`/plugin marketplace add MBrunoS/reviewkit` in Claude Code; `codex plugin marketplace add MBrunoS/reviewkit` in Codex).

## Set up the repository

Run `reviewkit` in the repository you want to review. When it isn't set up yet, the inbox offers to: press `i`, then choose Claude Code or Codex. The agent drafts `.reviewkit/project.md` (conventions, risk paths, how to run the app) and `.reviewkit/config.json`. You see them before anything is written. Commit them so the team shares them. See [Configuration](configuration.md).

The same from a shell, with no terminal UI: `reviewkit init`.

## Review a PR

From inside the repository, run `reviewkit` and press `n`. Type a PR number, a range or a commit, or choose one from the list, then pick what to run:

| Choice | Default | Options |
| --- | --- | --- |
| **Target** | The branch's open PR, else uncommitted work, else the branch's commits | Another PR, a commit, a range, uncommitted work (it asks what the work is for; no intent means Lite only) |
| **Depth** | Picked from the change's size and risk ([How it works](how-it-works.md#review-depth)) | Lite, Standard, Deep (`l`) |
| **Kind** | Code review | [QA](running-the-app.md#qa-mode): what to test, not what's wrong (`←`/`→`) |

With Claude Code and Codex both installed, `h` switches which one runs it; the popup shows who pays. `f` asks for `--full` on a PR that was reviewed before; `--join`, `--replace` and excluded paths are `reviewkit run start` flags.

The same from a terminal:

```bash
reviewkit run start <N>         # set it up (add --lite, --standard, --deep or --qa)
reviewkit run drive <run>       # run it with your own Claude Code or Codex
```

A review takes a few minutes and writes a **draft** to `.review/pr-<N>/runs/<seq>/report.md` (`.review/` is in `.git/info/exclude`). It **runs the PR's code**: the revert check installs dependencies and runs the changed tests, and Standard and QA start the app. The first review in a repository asks once ([Safety](running-the-app.md#safety)).

Then read it in the TUI (a run that delivers a report that renders is finished for you; `f` on its running screen, or `reviewkit run finish <run>`, finishes one that isn't), and act on it: `reviewkit post <run>` shows the report as a PR comment and posts only on your yes. See [the report](the-report.md). `reviewkit run cancel <run>` abandons an unfinished run.

**Reviewing again** after new commits covers only those commits and rechecks open findings; `--full` reviews everything. With no new commits nothing starts.

**Commits, ranges, stacks and uncommitted work** work the same way:

```bash
reviewkit run start --commit <rev>
reviewkit run start --range <base>..<head>
reviewkit run start --stack <top pr>
reviewkit run start --uncommitted --intent "Retry saves once"
```

**A stack of PRs** (each one's base branch is the one below it) is reviewed as one change, from the default branch to the top PR. `n` lists each stack as one option (`Stack  #12 → #13 → #14`); `--stack` takes its top PR. Each PR's title and description are the intent, and every finding says which PR of the stack it is on (`Should fix · high risk · PR #13`): the PR that added the lines it points at. A stack can't be posted as one PR comment, so copy its findings (`c`) or post them from each PR.

Intent comes from the commit messages (a stack's, from its PRs), or for uncommitted work from `--intent` (without it only Lite runs). Uncommitted work is pinned in a snapshot commit, so your checkout isn't touched, and it has no revert check. These have no incremental reviews.

**Expected paths.** To flag changes outside a PR's scope, list the paths in its description under `## Expected paths` (one backticked path or glob per bullet). A changed file outside the list is a **Should fix**.

## Talk it through with your agent

Press `a` in the TUI (or run `reviewkit guide run <run>`) to copy a prompt that hands a finished review to Claude Code or Codex (`A` opens the agent right there with it). The agent discusses the review and, **only when you ask**, runs `reviewkit post`, `issue`, `finding file|dismiss|reopen` or `manual` for you. It never starts reviews, never edits `.review/`, and posts only the text ReviewKit shows you, with the token it printed. `reviewkit guide agent` prints its rules. In a cloud session without `reviewkit`, `reviewkit guide run <run> --with-report` puts the report in the prompt.

## Setup is recommended, not required

Any GitHub repository works with no setup, but a review then doesn't know your conventions, risk paths or how to run your app. Choose **Update the setup** in the ⚙ menu (or run `reviewkit init --update`) after those change. It also offers [the PR template](pr-template.md).

## Update and uninstall

`reviewkit doctor` (and a line under the TUI's inbox) say when a release is out. `reviewkit update` moves `~/.reviewkit` to it, keeping your settings, and refusing while a review runs (`--check` only looks). To pin a release, set `REVIEWKIT_REF=v0.3.0` before the install line.

```bash
~/.reviewkit/install.sh --uninstall && rm -rf ~/.reviewkit
```

Your `settings.json` is kept. To remove what reviews left in a repository, run `reviewkit cleanup --purge` there first (`--history` also drops its finished reviews). ReviewKit's data folder is `$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`.
