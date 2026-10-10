# pr-review

AI-assisted PR review for Claude Code and Codex. An agent:

1. plans the tests a change needs without reading the PR's own tests,
2. explains every part of the diff against the PR's stated intent and checks its claims,
3. accounts for behaviour the PR removed,
4. checks whether the PR's tests actually fail when the change is reverted,
5. turns pre-existing bugs it finds nearby into issue drafts, and
6. writes one short report for the reviewer.

It's advisory: it never approves, merges, comments or files anything without the reviewer's say-so.

## Install

Needs git, Node 20+, and the `gh` CLI logged in.

```bash
git clone <this repo> ~/pr-review
~/pr-review/install.sh
```

The installer asks:
- which agents to install for: Claude Code, Codex, or both;
- which commands to add: `/review-pr` is always installed, plus `/review-init` and each stage on its own;
- which optional stages a full review runs: nearby bugs, the revert check, and execute and hand-off;
- whether explain and nearby run in background subagents, and on which models;
- where to put the `pr-review` command (default `~/.local/bin`).

| Flag | What it does |
| --- | --- |
| `--yes` | Asks nothing: reuses your last answers, or uses the defaults. Without a terminal, the installer behaves this way anyway. |
| `--dry-run` | Shows what would change, and changes nothing. |
| `--uninstall` | Removes everything the installer wrote. |

Re-running the installer starts from your last answers. What the installer writes is recorded in `~/.config/pr-review/install.json`, so a re-run removes whatever you deselected. It never replaces or deletes a file it didn't write.

Skills, and agents left on their default model, are links into the clone, so `git pull` updates them. An agent with a chosen model is a copy: re-run `./install.sh --yes` after pulling.

Your stage choices live in `~/.config/pr-review/settings.json`. `pr-review settings` shows what a review in the current repository will run.

## Review a PR

From inside the repository the PR belongs to:

| Claude Code | Codex | |
| --- | --- | --- |
| `/review-pr <N>` | `$review-pr <N>` | full review, draft report |
| `/review-pr <N> --finish` | `$review-pr <N> --finish` | finish after manual checks |
| `/review-pr <N> --post` | `$review-pr <N> --post` | also offer to post the report as a PR comment |

The report lands in `.review/pr-<N>/report.md`. That folder is added to the repository's `.git/info/exclude` on first use, so the review never changes tracked files.

## Fit it to a project (optional)

With no setup, any GitHub repository gets the plan, explain, nearby and audit stages and the report. The revert check runs vitest suites. For tests in other runners, the auditor reasons about them by hand and says they weren't run.

To teach the review about a project, run **`/review-init`** in it. The agent:
1. reads the repository: its docs, test setup, CI, auth, data access and schema;
2. drafts two files:
   - `.pr-review/project.md`: the project's risk areas, test levels, conventions, and what counts as a Blocker there. Every stage reads it.
   - `.pr-review/config.json`: extra test or generated path patterns, diff-signal rules, a mobile root, vitest config overrides;
3. validates the config with `pr-review check-config`;
4. shows you both drafts, and writes them only after you approve.

You commit them, so the whole team's reviews use them.

[`docs/pr-review.md`](docs/pr-review.md) explains every stage, the report, and each config field.

## Execute and hand-off (optional)

Two more stages run the PR head locally: probing untested cases with real API requests, and handing the reviewer a running app with seeded data and a checklist. They run when the project's `.pr-review/project.md` has a `## Running the app` section saying how to start the app on a throwaway database and how to sign in. `/review-init` drafts one. Otherwise they're skipped, and the report lists the manual checks.

## Develop

```bash
pnpm install
pnpm test        # unit tests for the deterministic parts
pnpm typecheck
```

The skills are prose instructions in `skills/`. Change them by running real reviews and noting the misses.
