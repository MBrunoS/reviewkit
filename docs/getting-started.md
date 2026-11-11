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

## Install the plugin

Claude Code:

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
/reviewkit:review 123
```

Claude Code namespaces plugin skills: the entry point is `/reviewkit:review`, with `/reviewkit:review-pr` as a compatibility alias. Stage skills stay hidden from its command menu.

Codex:

```bash
codex plugin marketplace add MBrunoS/reviewkit
```

Install ReviewKit from the desktop app's Plugins directory, then use `$review 123`. For local development, clone the repository and open it as a trusted project: `.agents/plugins/marketplace.json` points to `./` relative to the repository root. The desktop app discovers this marketplace after restart. This catalog uses `source: { source: "local", path: "./" }`, with `AVAILABLE` installation and `ON_INSTALL` authentication policy.

Both packages include the bundled CLI, skills, and a quiet SessionStart prerequisite check. It checks local Node 22.13+, git and gh availability. Diagnostics go to stderr. GitHub authentication is exercised by commands that contact GitHub. Hooks need the host's trust; the entry point also diagnoses missing prerequisites. ReviewKit owns no credentials. Plugin installation does not require pnpm, tsx or a build, and does not assume that plugin bin/ is on PATH. The entry point resolves the CLI from its installed skill path and supplies its absolute path to workers.

## Manual installation

For a setup that cannot install the plugin:

```bash
git clone git@github.com:MBrunoS/reviewkit.git ~/reviewkit
~/reviewkit/install.sh
```

Manual installation installs development dependencies for the installer itself. It links skills and the CLI into the selected Claude Code/Codex directories. `/review` (or `$review`) is the entry point; `/review-pr` remains an alias. Analysis skills are internal building blocks.

`--yes` reuses prior choices (also the default without a terminal); `--dry-run` previews changes; `--uninstall` removes recorded files. Settings live in `~/.config/reviewkit/settings.json` (overridable with `REVIEWKIT_CONFIG_DIR` or `XDG_CONFIG_HOME`). The installer records its files in `install.json` beside them.

Re-running an older install migrates recorded agent model choices into settings, removes unmodified agent links/copies and preserves edited copies. ReviewKit no longer installs named agents. Hand-edited model settings take precedence over old installer choices.

## Review a PR

From inside the repository the PR belongs to:

| Claude Code | Codex | What it does |
| --- | --- | --- |
| `/reviewkit:review <N>` | `$review <N>` | Every stage, then a draft report. It may offer a hand-off, which is checks only a person can do |
| `/reviewkit:review <N> --finish` | `$review <N> --finish` | After the hand-off: merges your results into the final report, from any session |
| `/reviewkit:review <N> --post` | `$review <N> --post` | Same, and at the end offers to post the report as a PR comment |

A review takes a few minutes. The report lands in the review run's folder, `.review/pr-<N>/runs/<seq>/report.md`, and the agent prints it in full at the end. The first review in a repository adds `.review/` to that repository's `.git/info/exclude`, so `git status` stays clean, without changing any tracked file.

What happens during a review: `how-it-works.md`. How to read the result: `the-report.md`.

## Fit it to a repository (optional)

With no setup, any GitHub repository gets the full analysis. A repository can teach ReviewKit about itself with two files in `.reviewkit/`:

- `project.md`: where things live, the project's risk areas, its test levels, and what counts as a Blocker there. Saying how to run the app turns on execute and the hand-off (`running-the-app.md`).
- `config.json`: which paths are tests or generated, rules for spotting risky changes in a diff, and test-runner overrides.

You don't write them by hand. Run **`/reviewkit:review init`** (Claude plugin) or **`$review init`** (Codex) in the repository:
1. The agent reads the repo and drafts both files.
2. It validates the config with `reviewkit check-config`.
3. It shows you the drafts, and writes them only after you say yes.

Commit them so the whole team's reviews use them. Details: `configuration.md`.

## Update

Update the marketplace/plugin in your host. Releases must bump the package and both plugin manifest versions together; plugin caches use the version to detect updates. For a manual clone, `git pull` updates linked skills and the bundle. Re-run `install.sh --yes` once when upgrading from the old agent-file installer. Changing a model in settings takes effect immediately on the next stage spec; no reinstall or file copy is needed.

## Uninstall

```bash
~/reviewkit/install.sh --uninstall
```

It removes every file listed in `install.json`, but never one you've changed since. To also remove what reviews left inside a repository (workspaces, review refs, temp worktrees), run `reviewkit purge` in that repository first.

