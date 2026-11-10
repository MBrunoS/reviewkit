# Architecture

> **Audience:** anyone changing ReviewKit. It maps every piece to its path and explains how they fit: the prose skills that the agents follow, the scripts they call through one command, the workspace a review writes, and the installer.

## What it is (and is not)

ReviewKit is **instructions plus scripts**:
- **Skills** (Markdown) tell an agent how to run each stage.
- The agent calls **scripts** (TypeScript) for everything that must be exact: fetching and splitting the diff, classifying paths, the revert check, validating the report, cleanup.

It is not a service, a CI check or a bot. It runs inside your own Claude Code or Codex session, with your `gh` login, and nothing leaves your machine without your yes.

## The pieces

| Path | What it is |
| --- | --- |
| `skills/review-pr/SKILL.md` | The coordinator: runs the stages in order, writes the report, offers the hand-off, finishes |
| `skills/review-pr/categories.md` | The finding categories, the evidence bar, the comment format, the caps |
| `skills/review-{plan,explain,nearby,audit,execute,handoff}/` | One stage each |
| `skills/review-init/` | Drafts `.reviewkit/` for a repository |
| `skills/*/agents/openai.yaml` | Makes each skill invocable in Codex |
| `agents/claude/review-*.md`, `agents/codex/review-*.toml` | The two background subagents (explainer, scout). Each only says "read this skill and follow it", so the stage logic lives in one place |
| `bin/reviewkit` | The command every skill runs. It runs the bundled scripts with plain `node`, from the repository under review |
| `dist/reviewkit.mjs` | The scripts bundled into one file by `pnpm build`. Committed, so running a review needs no `node_modules` |
| `scripts/review/` | The scripts (below) |
| `scripts/install/` | The installer (below) |
| `install.sh` | Checks prerequisites, installs the installer's dependencies, starts the installer |
| `.github/pull_request_template.md` | A PR template that asks for what the review works from: intent, acceptance criteria, decisions, blast radius |

### Skills address the tool, not a path

Skills and agents refer to scripts as `reviewkit <command>`, and to each other as `<root>/skills/<name>/SKILL.md`, where `<root>` is the output of `reviewkit root`. So the same files work wherever they're installed: user-level for Claude Code, `~/.agents/skills` for Codex, or inside a repository. The coordinator reads every stage's skill from `<root>`, whether or not that stage is installed as a command.

## Scripts

| Command | Script | What it does |
| --- | --- | --- |
| `reviewkit context <N> [--quick\|--deep] [--since-last]` | `context.ts` | Fetches the PR into `refs/review/pr-<N>` and writes the workspace's inputs. Removes the workspaces of closed PRs |
| `reviewkit revert-check <N>` | `revert-check.ts` | The revert check (`revert-check.md`) |
| `reviewkit check-report <N> [--final\|--trivial\|--head]` | `check-report.ts` | Validates `report.md` (`the-report.md`, "How the report is checked") |
| `reviewkit settings` | `settings.ts` | Prints which optional stages run here |
| `reviewkit check-config` | `check-config.ts` | Validates a project config |
| `reviewkit usage <N> [--line\|--json]` | `usage.ts` | Tokens the latest review of a PR used, per stage and model, from Claude Code's and Codex's session logs (`the-report.md`, "What a review costs") |
| `reviewkit cleanup [<N>…] [--trim] [--all] [--dry-run]` | `cleanup.ts` | Removes review workspaces, refs, local apps and temp worktrees |
| `reviewkit purge [--dry-run]` | `purge.ts` | Removes everything ReviewKit ever created for this repository, local apps included |
| `reviewkit stage <N> <stage>` | `stage.ts` | Marks a stage's start for `usage`. Refuses `nearby` before this run's `audit.md` |
| `reviewkit root` | `cli.ts` | Prints where ReviewKit is installed |
| `reviewkit help [<command>]` | `cli.ts` | Lists the commands, or one command's options |

Library modules, without a command:
- `paths.ts` classifies a path into its kind.
- `signals.ts` pulls facts out of a diff.
- `config.ts` reads `.reviewkit/config.json`.

The modules that decide things are pure (data in, data out), so they're unit-tested directly.

### How a command runs

- `bin/reviewkit` only finds the clone and runs `node dist/reviewkit.mjs "$@"`. Every command, `help`, `root` and `stage` included, lives in Node.
- `dist/reviewkit.mjs` is `scripts/review/cli.ts` bundled with esbuild, and only Node's built-in modules stay outside it. It's committed, so the clone needs no `node_modules` or `tsx` to run a review. Only the installer still does.
- **One table of commands.** `COMMANDS` in `cli.ts` holds each command's usage line, summary and options. `reviewkit help` is generated from it. Flags are parsed there with `node:util` `parseArgs`, strictly, so every command refuses an unknown flag the same way, with exit code 2.
- **Each command is a module exporting `main(args)`**, which gets its positionals and flags already parsed. `cli.ts` imports only the command it runs.
- **No `import.meta.url` entry checks.** In one bundle every module has the same `import.meta.url`, so such a check is true for all of them, and `cleanup`'s command would run inside `context`.
- Bundled, a command starts in about 40 ms, against about 130 ms through `tsx` (`reviewkit settings`, measured 2026-11-10).

## The review workspace

A review writes to `.review/pr-<N>/` in the reviewed repository. The folder is listed in that repository's `.git/info/exclude`, not its `.gitignore`, so no tracked file changes.

| File | Written by | Read by |
| --- | --- | --- |
| `meta.json` | context | everything: base and head commits, trivial flag, mobile platforms |
| `intent.md` | context | plan, explain: the PR body (bot summaries and template comments stripped) and the linked or referenced issues |
| `files.md` | context | plan, explain: changed files by kind, with line counts |
| `source.diff` | context | plan, explain: everything except tests and generated files |
| `tests.diff` | context | audit only |
| `signals.md`, `callers.md` | context | plan, explain |
| `plan.md` | plan | audit, nearby, report |
| `explain.md` | explain | nearby, report, `check-report` |
| `nearby.md`, `issues/*.md` | nearby | report; drafts are offered for filing |
| `revert-check.md`, `.json` | revert check | audit |
| `audit.md` | audit | execute, report |
| `execute.md`, `probes/` | execute | report |
| `checklist.md` | hand-off | Phase B |
| `app.pids` | execute, hand-off | cleanup: the local app's processes, stopped by the trim (`running-the-app.md`) |
| `report.md` | coordinator | you |

At the end, the workspace keeps `report.md`, any unfiled issue drafts, and `last-review.json`. The snapshot holds the previous head and merge base, plan, explanation, findings and a usage sample when available. It's saved only when `report.md` was drafted for the head in `meta.json` (`report-head.json`, written by `check-report`). A rerun rebuilds the other inputs.

## Installer

`scripts/install/` has three layers, so the part that decides what to install can be tested without a terminal:

| Layer | File | Does |
| --- | --- | --- |
| Prompts | `main.ts` | Asks the questions, or uses the last answers (`--yes`, or no terminal) |
| Plan | `plan.ts` | Pure: turns answers into a list of links and files to write. `SKILLS` lists every skill folder; the installer refuses to run if `skills/` has one it doesn't know |
| Apply | `apply.ts` | Writes the plan, and records each file in the manifest |

- **Links and copies.** Skills, the command, and agents on their default model are links into the clone, so `git pull` updates them. An agent with a chosen model is a copy, rendered with that model.
- **The manifest.** Every file the installer writes is recorded in `install.json`, next to `settings.json`. A re-run removes what you deselected. `--uninstall` removes what's listed, and the folders the installer created if they're empty.
- **Only our own files.** A file is replaced or removed only if it's still ours: a link into the clone, or a file whose content matches what we wrote. Anything else is reported and left alone.

Target folders and the variables that redirect them (used by the tests, and for unusual setups):

| Target | Default | Variable |
| --- | --- | --- |
| Claude Code skills and agents | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex agents | `~/.codex` | `CODEX_HOME` |
| Codex skills | `~/.agents/skills` | `REVIEWKIT_AGENTS_SKILLS_DIR` |
| The `reviewkit` command | `~/.local/bin` | `REVIEWKIT_BIN_DIR` |
| Settings and manifest | `~/.config/reviewkit` | `REVIEWKIT_CONFIG_DIR`, or `XDG_CONFIG_HOME` |

**Name clashes.** A repository can also carry its own copies of these skills and agents, Then Claude Code uses the **user-level skill** but the **project-level subagent**, so you'd get a mix of the two versions. Install user-level only once a repository's own copies are gone.

## Isolation and safety

- **Your checkout is never touched.** The PR is fetched into `refs/review/pr-<N>`, source is read with `git show`, and the revert check works in a temp worktree.
- **Never your dev database or `.env`.** Execute and the hand-off use a throwaway database, and start the app without the checkout's `.env`. `--database-url` refuses non-local hosts and the URL from `.env`.
- **Nothing reaches GitHub without you.** Issue drafts are offered one by one; `--post` shows the report and asks before commenting.
- **No browser.** The agents never drive one.

## Cleanup

Cleanup is automatic:
- A finished review keeps `report.md`, the last-review snapshot and unfiled drafts, and stops the local app if one was started.
- The next review in the repository removes the workspaces of closed PRs and revert-check worktrees over an hour old.

To remove everything at once, in every worktree of the repository:

```bash
reviewkit purge --dry-run   # list only
reviewkit purge             # remove
```

A review running in another session breaks if you purge.
