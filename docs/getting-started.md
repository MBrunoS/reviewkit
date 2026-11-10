# Getting Started

> **Audience:** anyone installing ReviewKit or running their first review. It covers what you need, what the installer asks, how to review a PR, and how to fit the review to a repository.

**ReviewKit** prepares a pull-request review for a person. An agent in Claude Code or Codex:
- plans the tests the change needs without reading the PR's own tests;
- explains the diff against the PR's stated intent;
- checks whether the PR's tests actually fail without the change;
- writes one short report.

It's advisory: it never approves, requests changes, merges, comments or files anything without your yes in the session.

## What you need

- **git**, and **Node 22.13** or newer. ReviewKit keeps its records of review runs in SQLite, through Node's built-in `node:sqlite`.
- **The `gh` CLI**, logged in (`gh auth login`). ReviewKit reads PRs and issues with it.
- **Claude Code or Codex**, or both.
- A repository whose `origin` is on GitHub. Reviews run from inside it.
- **A JavaScript or TypeScript repository.** ReviewKit supports only these for now. The revert check runs vitest; with jest or another runner, or in a repository in another language, it reports "not applicable" and the audit reasons about those tests by hand (`revert-check.md`).

## Install

```bash
git clone git@github.com:MBrunoS/reviewkit.git ~/reviewkit
~/reviewkit/install.sh
```

`install.sh` checks the prerequisites, installs ReviewKit's own dependencies into the clone, and starts the installer. The installer asks:

| Question | Default | Notes |
| --- | --- | --- |
| Install for which agents? | whichever it finds | Claude Code, Codex, or both |
| Which commands should appear? | `/review-init` and the four analysis stages | `/review-pr` is always installed. A stage you leave out still runs inside `/review-pr`; this only decides which commands appear in your list |
| Which optional stages should `/review-pr` run? | all | Nearby bugs, the revert check, execute and hand-off. See `configuration.md` |
| Run explain and nearby in background subagents? | yes | Then you pick a model for each, or keep the default |
| Where should the `reviewkit` command go? | `~/.local/bin` | It must be on your `PATH`: the skills run it |

It then shows a summary and asks for a final yes.

| Flag | What it does |
| --- | --- |
| `--yes` | Asks nothing: reuses your last answers, or uses the defaults. Without a terminal it does this anyway |
| `--dry-run` | Shows what would change, and changes nothing |
| `--uninstall` | Removes everything the installer wrote |

Where things go:

| What | Where |
| --- | --- |
| The `reviewkit` command | `~/.local/bin/reviewkit`, a link into the clone |
| Skills | `~/.claude/skills/review-*` (Claude Code); `~/.agents/skills/review-*` (Codex). Links into the clone |
| Subagents | `~/.claude/agents/review-*.md`, `~/.codex/agents/review-*.toml`. Links, or copies when you picked a model |
| Your settings | `~/.config/reviewkit/settings.json` |
| What the installer wrote | `~/.config/reviewkit/install.json` |

Nothing is written to the repositories you review. Each target folder can be redirected (see `architecture.md`, "Installer").

## Review a PR

From inside the repository the PR belongs to:

| Claude Code | Codex | What it does |
| --- | --- | --- |
| `/review-pr <N>` | `$review-pr <N>` | Every stage, then a draft report. It may offer a hand-off, which is checks only a person can do |
| `/review-pr <N> --finish` | `$review-pr <N> --finish` | After the hand-off: merges your results into the final report, from any session |
| `/review-pr <N> --post` | `$review-pr <N> --post` | Same, and at the end offers to post the report as a PR comment |

A review takes a few minutes. The report lands in the review run's folder, `.review/pr-<N>/runs/<seq>/report.md`, and the agent prints it in full at the end. The first review in a repository adds `.review/` to that repository's `.git/info/exclude`, so `git status` stays clean, without changing any tracked file.

What happens during a review: `how-it-works.md`. How to read the result: `the-report.md`.

## Fit it to a repository (optional)

With no setup, any GitHub repository gets the full analysis. A repository can teach ReviewKit about itself with two files in `.reviewkit/`:

- `project.md`: where things live, the project's risk areas, its test levels, and what counts as a Blocker there. Saying how to run the app turns on execute and the hand-off (`running-the-app.md`).
- `config.json`: which paths are tests or generated, rules for spotting risky changes in a diff, and test-runner overrides.

You don't write them by hand. Run **`/review-init`** in the repository:
1. The agent reads the repo and drafts both files.
2. It validates the config with `reviewkit check-config`.
3. It shows you the drafts, and writes them only after you say yes.

Commit them so the whole team's reviews use them. Details: `configuration.md`.

## Update

```bash
git -C ~/reviewkit pull
```

Skills, and agents left on their default model, are links, so they update with the pull. An agent you gave a model is a copy: after pulling, run `~/reviewkit/install.sh --yes` to refresh it. A re-run keeps your answers and any hand edits to `settings.json`.

## Uninstall

```bash
~/reviewkit/install.sh --uninstall
```

It removes every file listed in `install.json`, but never one you've changed since. To also remove what reviews left inside a repository (workspaces, review refs, temp worktrees), run `reviewkit purge` in that repository first.
