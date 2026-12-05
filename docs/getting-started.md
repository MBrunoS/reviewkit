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
- **A JavaScript or TypeScript repository.** ReviewKit supports only these for now. The revert check runs vitest, jest, node:test, mocha and bun test, and any runner that writes JUnit XML once it's configured. Tests it can't run, such as a repository in another language, are listed as not revert-checked, and the audit reasons about them by hand (`revert-check.md`).

From inside a repository, `reviewkit doctor` checks all of this and says what to fix: Node, git and the origin, gh and its login, an agent CLI for headless reviews, your settings, the repository's `.reviewkit/` files, and a test runner for the revert check. It exits 1 when something would stop a review. `--json` prints the checks for scripts. In a terminal, `reviewkit ui` shows the same checks, and your settings, behind `s` ([tui.md](tui.md#settings-and-doctor)).

## Install the plugin

Claude Code:

```text
/plugin marketplace add MBrunoS/reviewkit
/plugin install reviewkit@reviewkit
/reviewkit:review 123
```

Claude Code namespaces plugin skills: the entry point is `/reviewkit:review`. Stage skills stay hidden from its command menu.

Codex:

```bash
codex plugin marketplace add MBrunoS/reviewkit
```

Install ReviewKit from the desktop app's Plugins directory, then use `$review 123`. For local development, clone the repository and open it as a trusted project: `.agents/plugins/marketplace.json` points to `./` relative to the repository root. The desktop app discovers this marketplace after restart. This catalog uses `source: { source: "local", path: "./" }`, with `AVAILABLE` installation and `ON_INSTALL` authentication policy.

Both plugins wrap the bundled ReviewKit CLI. SessionStart checks for Node 22.13+, git and gh, then initializes personal settings. The review skill runs the same setup on first use when hooks are disabled or awaiting trust. If the host blocks access to your configuration directory, allow the setup command through its permission prompt or trust the ReviewKit SessionStart hook. If a command that contacts GitHub reports an authentication error, run `gh auth login`.

In Claude Code, SessionStart adds `reviewkit` to the session's Bash PATH. In Codex and in sessions that skipped the hook, the skill puts its bundled CLI on PATH for each command. Each plugin uses the CLI version it ships. For a `reviewkit` command in your regular terminal, use [Manual installation](#manual-installation) and add the chosen bin directory to PATH. Plugin setup uses plain Node and Bash.

Both plugins and Manual installation share `~/.config/reviewkit/settings.json`. Set `REVIEWKIT_CONFIG_DIR` to choose a different directory, or `XDG_CONFIG_HOME` to use its `reviewkit/` subdirectory. Use `review settings` to customize models and optional stages. Use `reviewkit init` in a repository to set it up ([Fit it to a repository](#fit-it-to-a-repository-optional)).

## Manual installation

To install the CLI for your terminal and link the agent skills:

```bash
git clone git@github.com:MBrunoS/reviewkit.git ~/reviewkit
~/reviewkit/install.sh
```

Manual installation installs development dependencies for the installer itself. It links `reviewkit` into the selected bin directory (default `~/.local/bin`) and links skills into the selected host directories. The entry point is `/review` in Claude Code or `$review` in Codex.

`--yes` reuses prior choices and is the default without a terminal. `--dry-run` previews changes. The installer records its links in `install.json` beside the shared settings.

Re-running an older install migrates recorded agent model choices into settings, removes unmodified agent links/copies and preserves edited copies. ReviewKit no longer installs named agents. Hand-edited model settings take precedence over old installer choices.

## Review a PR

From inside the repository the PR belongs to:

| Claude Code | Codex | What it does |
| --- | --- | --- |
| `/reviewkit:review <N>` | `$review <N>` | Starts `reviewkit review <N> --headless`: every stage, then a draft report. It runs no PR code and has no hand-off |

The agent starts the review and waits for it; it doesn't coordinate it (#158). Read the draft, then `reviewkit run finish <run>`, or F in `reviewkit`, finishes it. To post the report as a PR comment, `reviewkit post <run>` (or `p` in `reviewkit`) shows it first and sends it only on your yes.

Which target, level and purpose fits a change, and what routing picks on its own: [Choosing a review](choosing-a-review.md).

You don't have to remember these. Ask the agent in your own words, such as "review PR 12", "review this branch" or "I fixed it, check again", and it runs the matching command. With no PR number, it reviews the branch's open PR, and says which it picked.

**A review you walked away from.** Once the report is delivered, a review finishes on its own: it records the finding statuses and the usage, renders the final report and marks the run finished, so the next review builds on it. What it still asks of you (manual checks without a result, issue drafts, a post you asked for with `--post`) doesn't keep it open: `reviewkit closeout <run>` lists it on a `Waiting for you:` line, `reviewkit ui` shows it on the review and on Home, and `reviewkit manual`, `issue` and `post` do it on the finished run. A hand-off still pending is finished as not done, and the finish says so. A headless draft waits for you to read it: `reviewkit run finish <run>` (or F in `reviewkit ui`) finishes it, as it does any delivered run; it never posts or files anything, and says what it left undone. A run left waiting or idle for a week (`retention.unfinishedDays`), or whose PR closed or moved on, is settled at the next start or `reviewkit cleanup`: finished with what it left undone if its report was delivered, else abandoned as stale. `reviewkit run cancel <run>` abandons an unfinished run and keeps its work.

**Reviewing again** covers only the commits since the last finished review, unless you ask for `--full` ([Choosing a review](choosing-a-review.md#reviewing-again)).

A review takes a few minutes. The report lands in the review run's folder, `.review/pr-<N>/runs/<seq>/report.md`, and the agent relays the CLI’s verdict, asks and report location at the end. `reviewkit report <run> --show` prints the full report, and `reviewkit ui` (or plain `reviewkit` in a terminal) browses it full screen ([tui.md](tui.md)). The first review in a repository adds `.review/` to that repository's `.git/info/exclude`, so `git status` stays clean, without changing any tracked file.

**Talk it through in your own agent.** `reviewkit guide run <run>` prints a short prompt about the run, and `a` in `reviewkit` copies it: paste it into Claude or Codex, and it can explain the findings, re-check the code, word a comment, and post or file only once you said yes to the exact text ([Discussing a review in your agent](your-agent.md)).

What happens during a review: [How it works](how-it-works.md). How to read the result: [Reading the report](the-report.md).

### Review a commit or a range

> **Run them from the TUI for now (#161).** Commits, ranges and uncommitted work were reviewed in the plugins' review session, which no longer coordinates a review. Start one in the TUI (`reviewkit`, then `n`), which runs it with your own Claude Code or Codex, or with `reviewkit run start --commit <rev>` (or `--range`, `--uncommitted`) and the `reviewkit run drive <run>` it prints ([The TUI](tui.md#starting-a-review)). The commands below in the agent describe them as they worked.

To review work before it has a PR, name a commit or a range instead of a PR number:

| Claude Code | Codex | What it reviews |
| --- | --- | --- |
| `/reviewkit:review --commit <rev>` | `$review --commit <rev>` | One commit, against its first parent |
| `/reviewkit:review --range <base>..<head>` | `$review --range <base>..<head>` | The commits in `<head>` that `<base>` lacks, as `git log <base>..<head>` lists them, diffed from their merge base |

Every level works. The differences from a PR review:

- **Intent** comes from the commit messages only, and the report says so. There is no description, linked issue, expected-paths list or device checklist.
- **Folders and runs** are named by target: `.review/commit-<sha12>/`, `.review/range-<base12>-<head12>/` (and `.review/uncommitted-<sha12>/` below), with run IDs such as `commit-0123456789ab-1`. `reviewkit status`, `cleanup` and `--verbose` take that key.
- **Not available:** incremental reviews and `--full`, `--post`, headless reviews and `watch`, which all need a PR. Cleanup never removes these folders on its own: use `reviewkit cleanup <key>`, `--all` or retention.
- **Report links** point at the commits on the `origin` repository, so they open once the commits are pushed. A root commit, or a repository with no GitHub `origin`, can't be reviewed this way.

### Review uncommitted work

To review before committing, review the working tree:

| Claude Code | Codex | What it reviews |
| --- | --- | --- |
| `/reviewkit:review --uncommitted` | `$review --uncommitted` | Staged and unstaged changes, and new files `git add -A` would take, against `HEAD` |
| `/reviewkit:review --uncommitted --staged` | `$review --uncommitted --staged` | Only what is staged |
| `/reviewkit:review --uncommitted --standard --intent "Retry saves once"` | `$review --uncommitted --standard --intent "Retry saves once"` | The same at a higher level, with a one-line stated intent |

- **What gets reviewed is pinned.** `run start` copies the changes into a snapshot commit on top of `HEAD`, pinned at `refs/review/uncommitted-<sha12>`. Your checkout, index and branches aren't touched, and edits made during the review don't change it. The same changes always make the same snapshot.
- **Intent** is the `--intent` line alone. Without it only Lite runs, and the report says intent wasn't given; asking for a higher level without `--intent` is refused.
- **Changing levels:** `--uncommitted --lite --replace-run <run>` reuses that run's pinned snapshot, even after further edits or commits. Keep its `--staged` and `--intent` options. Start without `--replace-run` to review the current changes instead.
- **No revert check**: the change has no commit of its own to revert.
- **Report links** point at the snapshot commit, which is never pushed, so they don't open on GitHub. Read the cited lines in your checkout instead.
- **Cleanup:** a plain `reviewkit cleanup` removes snapshots that no active run uses, with their refs.

A pre-push hook can run an advisory Lite review of what the push sends, then of anything still uncommitted. It never blocks the push. Save it as `.git/hooks/pre-push` and make it executable; with Codex, use `codex exec '$review …'` instead of `claude -p`:

```sh
#!/bin/sh
# Advisory: review what this push sends, then any uncommitted work. Never blocks the push.
upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null) || exit 0
if [ -n "$(git rev-list "$upstream..HEAD")" ]; then
  claude -p "/reviewkit:review --range $upstream..HEAD --lite" || true
fi
if [ -n "$(git status --porcelain)" ]; then
  claude -p "/reviewkit:review --uncommitted" || true
fi
exit 0
```

The hook needs the commits' branch to have an upstream. Reports land in `.review/<target>/runs/<seq>/report.md`.

### Run an advisory review without an interactive session

From a trusted checkout of the target repository, run:

```bash
reviewkit review 123 --headless --host codex
reviewkit watch --label agent-review --author 'my-agent[bot]' --host codex
```

Use `--host claude` for Claude Code. With no host specified, ReviewKit picks Claude Code if it's on PATH and Codex otherwise. The chosen agent uses its existing login or API key. Its account or API project pays for model usage. A plan login (Claude Pro or Max, a ChatGPT plan) is only for reviews a person starts: `watch`, and `review --headless` in CI (when `CI` or another CI service's variable is set), refuse to start without an API key in the environment (`ANTHROPIC_API_KEY`, or Bedrock or Vertex, for Claude; `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex). ReviewKit never passes a plan token such as `CLAUDE_CODE_OAUTH_TOKEN` to the agent. GitHub authentication comes from `gh`. Use `--lite`, `--standard`, `--deep` or `--ultra` to select the review level and `--head <sha>` to require a particular PR head.

Headless Phase A reads the diff and tests, then saves `report.md` and a validated `review.json` with `phase: draft` and `mode: headless`. It skips test execution, the local app and the hand-off. These artifacts are advisory AI evidence only. They can inform a gate but never count as a human review. The draft waits for you to read it: `reviewkit run finish <run>` or F in `reviewkit ui` finishes it, and a week later (`retention.unfinishedDays`) the next start or `reviewkit cleanup` does. Its final review keeps `mode: headless`, with no `confirmedBy`, since no person confirmed it.

Both headless commands reuse the repository’s record of a reviewed PR head. A direct `review --headless` returns the existing draft or final review when its artifacts are available. With `--json`, `status` is `created` or `reviewed`. After cleanup, a completion receipt still gives `status: reviewed` and the head SHA.

A new head of a PR that a person has finished reviewing gets an incremental review, as in a session: only the commits since that review, with its open findings rechecked. A headless draft, or a headless review finished without a person's confirmation, is never the baseline, since no one has confirmed it. Pass `--full` to `review --headless` or `watch` to review the whole PR every time.

`watch` makes one pass, so it can run from cron or another local scheduler. It selects open PRs whose label **or** author matches and records their heads in the repository's shared SQLite database. A head counts as reviewed after both artifacts pass validation. Later passes skip it, including after a PR is reopened. A failed attempt can be retried on the next pass. If the launcher is hard-stopped, the next pass can retry after its claim expires, within two minutes of its last heartbeat. A PR that advances before it starts will be picked up on a later pass at the new head.

#### GitHub Actions

The composite action runs on a trusted checkout with a preinstalled agent and its API key in the environment, as below: in CI, a plan login is refused. It uploads the two review files when available. It also shows the report on the workflow run's summary page, without the `Usage:` line; set the `summary` input to `'false'` to turn that off. Deduplication uses the checkout’s shared SQLite state, so separate fresh runners have separate review histories. Use a read-only GitHub token and a dedicated model credential. Start with a maintainer-triggered workflow for trusted PRs. Keep the PR head out of the runner's checkout and use a pinned ReviewKit action revision.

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

For Claude Code, install its CLI, select `host: claude` and pass `ANTHROPIC_API_KEY` from your repository's secrets. On an event with a known PR head, pass it as the action's `head` input so a superseded event cannot review a different commit.

### Optional GitHub delivery

The headless Action accepts `sarif: 'true'` to export and upload SARIF with `github/codeql-action/upload-sarif@v4`, and `github-check: 'true'` to create an advisory check whose conclusion is always neutral. Both default to false. The report summary is rendered from review.json. The Action also exposes the generated SARIF path as its sarif output and includes it in the review artifact.

For SARIF, grant the workflow `security-events: write` (and `actions: read` for private repositories when needed by upload-sarif), and enable supported code scanning. The Action pins upload-sarif's ref to `refs/pull/<N>/head` and sha to the reviewed commit. Because the uploader reads Git HEAD before its sha input, the Action also supplies a temporary worktree pinned to that commit, created with `--no-checkout` and removed after upload. No reviewed files are checked out or executed. This keeps a workflow_dispatch invocation from attaching findings to the default branch's GITHUB_SHA. GitHub's uploader ignores these overrides for fork PRs; keep publishing off when the fork's token/event context cannot support it. Findings outside GitHub's changed-line scope may only appear in code scanning. For a neutral check, grant `checks: write` to the supplied GitHub Actions/App token. Inline review publishing is an explicit CLI action and needs `pull-requests: write`.

Live verification on 2026-11-25: [the disposable publication workflow](https://github.com/MBrunoS/reviewkit-publication-probe-20261125/actions/runs/45627764853) passed all four combinations of the SARIF and check inputs with a workflow token granting `checks: write` and `security-events: write`. It used synthetic Phase A output and the real composite publication steps, asserted neutral checks and processed SARIF analyses on the PR head rather than the workflow SHA, and checked disabled-input controls. The original action at `4d1e39b` reproduced the SARIF checkout-SHA mismatch; the verified action includes the temporary-worktree fix.

Fork pull requests commonly receive read-only tokens, so publish from a trusted authorized workflow or leave these inputs off. Do not run untrusted PR code with write credentials or use pull_request_target to execute PR code. These switches deliver the validated review; they do not run app tests or submit a human review. See [the adapter contract](review-spec.md#delivery-adapters).

### Declare a PR's expected paths

If you want ReviewKit to flag changes outside the PR's intended scope, add a path list to the PR description:

```markdown
## Expected paths

- `src/billing/**`
- `tests/billing/`
```

The CLI compares that list with the files Git reports as changed across the full PR. Extra paths produce a **Should fix** finding. Without an explicit list in the PR or a linked closing issue, the report says scope could not be checked. See [Expected scope](review-spec.md#expected-scope).

## Fit it to a repository (optional)

With no setup, any GitHub repository gets the full analysis. A repository can teach ReviewKit about itself with two files in `.reviewkit/`:

- `project.md` holds the project's conventions, test levels, and [review rules](configuration.md#review-rules-and-organization-history), including checks that apply only to certain changes. Adding app setup instructions turns on execute and the hand-off.
- `config.json` classifies test and generated files, defines diff signals, and sets test-runner overrides.

Run **`reviewkit init`** in a terminal, in the repository, to draft these files. It's the one way to set a repository up. It starts Claude Code or Codex for the setup, or copies the prompt for you to paste into an agent session. `reviewkit` is in your terminal with [Manual installation](#manual-installation). Then:
1. The agent reads the repo and drafts both files.
2. It validates the config with `reviewkit check config`.
3. If the repository has no PR template, it drafts one from [ReviewKit's template](pr-template.md).
4. It shows you the drafts, and writes them only after you say yes.
5. When the session ends, `reviewkit init` points you to `reviewkit`, the terminal UI, to start a review.

You can edit the files directly and commit them so the whole team uses the same rules. On each review, the CLI matches the configured paths and diff signals. The agent reads the applicable rules and checks whether the change follows them. See [Configuration](configuration.md).

## Update

Update the marketplace/plugin and start a new session to use the new bundle. Setup preserves your existing settings. For Manual installation, `git pull` updates the linked skills and bundle. Re-run `install.sh --yes` once when upgrading from the old agent-file installer. Changing a model in settings takes effect on the next stage spec.

## Uninstall

Remove the plugin through its host and start a new session. Plugin command paths are session-scoped, so the host's cache can be removed independently of the terminal command.

For Manual installation:

```bash
~/reviewkit/install.sh --uninstall
```

Manual uninstall removes its recorded links and unmodified legacy agent files. Both uninstall methods preserve shared `settings.json` for other installations. To remove what reviews left inside a repository (workspaces, review refs, temp worktrees), run `reviewkit cleanup --purge` in that repository first (`--history` also removes its finished reviews from `~/.local/share/reviewkit/state.db`). It also deletes the log cache that usage measurement keeps, in `log-cache/` beside the state database in the data folder (`$REVIEWKIT_DATA_DIR`, else `$XDG_DATA_HOME/reviewkit`, else `~/.local/share/reviewkit`). It holds what ReviewKit read from your agents' session logs, and only what measuring a review's tokens and `reviewkit check trace` need: token counts, each tool call's name, directory, command line and the paths it touched, ReviewKit's own replies, and the headless launch and `--finish` lines of prompts. It doesn't keep the rest of what you typed, the contents of files a tool wrote (except a review's `explain.md` paraphrase), or what other commands printed. To remove all of ReviewKit's data, delete the data folder.

