# Development

> **Audience:** anyone changing ReviewKit itself. It covers the tests, how to change a skill safely, what to do with a review that missed a bug, the house style for these docs, and the known gaps.

## Setup and tests

```bash
pnpm install
pnpm test        # vitest: everything under tests/
pnpm typecheck
pnpm build       # bundles scripts/review/ into dist/reviewkit.mjs, and scripts/tui/ into dist/reviewkit-tui.mjs
```

**Rebuild after changing `scripts/review/` or `scripts/tui/`, and commit `dist/` with it.** `reviewkit` runs the bundle, not the sources, so until you rebuild it runs the old code. CI (`.github/workflows/ci.yml`) rebuilds and fails when the committed bundle differs. `esbuild` is pinned to an exact version, because its output can change between versions. To run a command from the sources instead, use `pnpm exec tsx scripts/review/entry.ts <command> …`.

| Tests | Cover |
| --- | --- |
| `tests/unit/review/paths.test.ts` | Path kinds with no config and with a sample monorepo's config, mobile platforms |
| `tests/unit/review/runners.test.ts` | The revert check's runner detection, commands, and each result parser on recorded reporter output in `tests/fixtures/runners/` |
| `tests/unit/review/revert-check.test.ts` | The revert check end to end, through the bundle, on throwaway repositories: node:test always, bun test where bun is installed, and jest, vitest, mocha and a JUnit command with `REVIEWKIT_E2E_INSTALL=1`, since they install from the npm registry |
| `tests/unit/review/revert-job.test.ts` | When `work` says to start the revert check, the saved-result match, and the workspace lock a second invocation waits on |
| `tests/unit/review/signals.test.ts` | Diff parsing, env vars across languages, changed symbols, removed behaviour, signal rules |
| `tests/unit/review/check-report.test.ts` | The report validator, including a report from a project without a runnable app, and the hand-off |
| `tests/unit/review/check-config.test.ts` | Config validation and classification warnings |
| `tests/unit/review/settings.test.ts` | Settings location, merging, and which stages run |
| `tests/unit/review/cleanup.test.ts` | Cleanup selection, trimming, stopping a local app, and leftover worktrees |
| `tests/unit/review/cli.test.ts` | The committed bundle, in a temp repository: one command at a time, flags refused the same way, a run moved through its stages, an earlier run's folder left untouched, `cleanup` deleting a PR's records, `cleanup --purge` keeping finished runs and other repos' records and deleting the host log cache, and leaving other repos' temp worktrees alone, and `post` and `issue` previewing, then sending once with the token through a stand-in `gh`. Each test gets its own `TMPDIR` |
| `tests/unit/review/runs.test.ts` | Every allowed and refused stage step, the next stages, run ids, the stages skipped up front |
| `tests/unit/review/stats.test.ts` | The stats export: an empty history, older runs without usage, settings or statuses, Markdown-only reviews, incremental runs and the lifecycle track across them in JSON and CSV, every CSV kind, the `--pr`, `--since` and all-repositories filters, schema validation, CSV quoting |
| `tests/unit/review/timings.test.ts` | Run timings (#152): the migration from schema 24, setup spans written with the activation and none when the start fails, every stage attempt kept across a retry and ended on an interruption, script spans and their failed outcome, the revert check's passes, mutation, prepare and headless sessions grouped, `reviewTiming`'s `setupMs` and `scriptMs`, the stats export's fields (JSON, CSV, schema, stage yield) with older runs as null, and time next to tokens in the stage yield |
| `tests/unit/review/trace-check.test.ts` | The trace checker on review logs written in Claude Code's and Codex's formats, in `tests/fixtures/traces/`: one review that keeps every rule, and one that breaks each, per host |
| `tests/unit/review/logs-cache.test.ts` | Reading host logs once (#151): `check trace` and the usage summary give on every fixture what they gave before #168 reduced the streams (`tests/fixtures/traces-results.sha256.json`); the fixture logs parse the same with no cache, a warm cache and whole (`tests/fixtures/traces-streams.sha256.json`, retaken at #168); the cache holds no prompt, written file or output beyond what a rule reads, and no-polling still tells reduced calls apart; appends split mid-line, mid-character and across a read chunk; a streamed reply's later usage, a tool result, the session, Codex's cumulative counts and a polled shell, each across a save; a shrunk, replaced or rewritten log, one edited in place at the same size, a damaged entry, segment or record or one from another build (the code key), an unwritable one, pruning and purging by the cache's own names; an append writing a small segment, segments merged as they pile up, a torn append, and two processes saving at once; lines no accessor recognises counted, and the gap they give, counted in the review's own logs, else in all of them; and a second measurement that parses only the bytes appended |
| `tests/unit/review/actions.test.ts` | The action log (#158): where an action came from for each environment (the TUI's children first, a review session, each host's shell variables, else the CLI), the words for it, `run_actions` oldest first and deleted with its run, refused origins and hosts, and the migration from schema 25 |
| `tests/unit/review/manual.test.ts` | Manual check results after the report (#158): the report's result, then `checklist.md`'s where it has none, then the newest recorded one, with who recorded it, unless the check's result in `checklist.md` was edited after it was recorded; the log keeping every result and the run's files untouched; refusing an unknown check, a fail without a note, a note with newlines or control characters, a run without checks, an active run before its report, a headless lease and a stopped run; a QA run's checks |
| `tests/unit/review/post.test.ts` | Posting and filing with a preview and a token (#158), against a stand-in for `gh api` (nothing reaches GitHub): the whole report as `report --show` prints it without its `Usage:` line, with the manual results recorded since; chosen findings; escape, control and invisible characters cleaned out; the token stable, and changed by the text, the findings or a new result; one send per token, a wrong or stale token refused before anything is sent, a send GitHub surely refused (4xx, no gh, logged out) that can be confirmed again, one whose answer was lost after GitHub made it (a timeout) found by its body or title on the next confirm and never sent twice, one sent again only once it can't be on its way and isn't there, and a refusal when GitHub can't be asked; a URL from the answer's id or number; the token covering what it records, so a decision since refuses it; only the run's repository (its key, the origin, or the PR's for a fork), never `..`; an older export posting its `report.md` and filing its drafts; what posting files (not what was already decided, nothing for a QA run); refusing a run that isn't a PR, has no report, is held headless or was cancelled, and a comment over GitHub's limit; issue drafts listed, the label only when the repository has it, filed once with `Filed: <url>` and their findings filed, and refusing a path, a missing draft or workspace, or a draft without a title |
| `tests/unit/review/state.test.ts` | The database: runs and their numbering, joining an active run, replacing one, two connections and three racing processes on one file, usage history, deletion |
| `tests/unit/review/pr-template.test.ts` | The shipped PR template: identical to ReviewKit's own, its trivial box matched by the default `trivialCheckbox`, no live `## Expected paths` heading |
| `tests/unit/review/docs.test.ts` | The docs against the code, both ways: every doc linked from `docs/README.md`; every `reviewkit` command and flag the docs show exists, and every command, subcommand, form and verb has a row in `architecture.md`'s Scripts table, with every flag of a user command's usage line shown somewhere; the stage prerequisites, and exactly the database tables and existing modules, in `architecture.md`; the default settings and each host's models in `configuration.md`, and who reads each `project.md` section; routing's thresholds; and the report header's example |
| `tests/unit/review/depth.test.ts`, `routing-signals.test.ts` | Routing: change regions and their size, the per-file cap, comment detection, the Lite line limit, breadth for Deep, the built-in and project risk paths, and the reason's wording (#120) |
| `tests/unit/tui/browser.test.tsx` | The report browser rendered by `ink-testing-library` at 100×30 and 60×20, keys sent through stdin: a code review and a QA run, expanding, tabs, the filter, the help, filing and dismissing, and posting or filing an issue only after a preview, `y` sending it with that preview's token and `esc` nothing, its rows wrapped by display width (wide characters, emoji, tabs) so nothing sent is cut off; the selected finding kept selected when a reload adds rows above it. Frames are snapshots |
| `tests/unit/tui/drive.test.ts` | Which runs `R` can run (`RunSummary.drive`): one nothing runs, an interrupted one, one waiting for its estimate, and not one partway through in an agent session, held by a launcher, a headless draft or QA; `run drive` detached with a stand-in bundle: its arguments and environment, a refusal read back from this launch's log, one left running that outlives the wait (#161) |
| `tests/unit/tui/source.test.ts` | The browser's data on a real state database: the runs it offers, decisions recorded as `finding file|dismiss|reopen` record them, as the TUI's, each run's activity, a change mark that moves when another connection writes and not for its own writes, a post previewed and sent through `reviewkit post` in a child process with a stand-in `gh`, and only user commands as actions |
| `tests/unit/tui/refresh.test.tsx` | The review read again when another connection changes the database (#158): a decision and its undo recorded elsewhere show without a key, with where it came from, a change made while Usage was open shows on the way back, and nothing is read again while nothing changed |
| `tests/unit/tui/start.test.ts` | The start wizard's choices checked as `run start`'s arguments: each target, level, purpose and advanced option read back by the CLI's own parser, hostile typed values (flags, quotes, `$(…)`, control and invisible characters) refused or kept as one argument, the shown command read back by a shell to the same list; the host pinned for `run drive`, QA refused, and the run id read back from what `run start` prints (#161); only user commands named |
| `tests/unit/tui/start-preview.test.ts` | The start preview over seeded git repositories (git config isolated with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`, a stand-in `gh`), in its child process from `dist/`: the target `run start` would find, a PR without fetching it, incremental and unchanged PRs, excludes, nothing written (every database table, the refs, `.review/`, the object store and the index compared before and after), and the same target, baseline, route, excludes and estimate `run start` then records (commit, uncommitted with and without an intent, staged, a PR, an incremental PR, project excludes, a risk path, QA), and an aborted preview that leaves no `gh` it was waiting on behind |
| `tests/unit/tui/start-wizard.test.tsx` | The start wizard rendered at 100×30 and 60×20 over seeded repositories: each step as a snapshot through to the copied `run start` command, a review of commits started for real with `run drive` stubbed, its Stages, and `R` running it again (#161), QA refused with why, prompts refusing hostile values, QA only with `## Running the app`, `n` from the run list, no escape sequence from gh output, and the drawn command read back by a shell to the copied command's arguments, at 40×10 too |
| `tests/unit/tui/history-settings.test.tsx` | History, settings and doctor rendered at 100×30 and 60×20 over the `reviews-v0.8` fixture runs: status's columns and the profile's label, the filter, the settings in force, the doctor's checks while running and done, `?` on every screen, and the keys between the screens. Then against the CLI: the settings `reviewkit settings` prints, the checks `reviewkit doctor --json` prints, and nothing written |
| `tests/unit/tui/usage.test.tsx` | The Usage screen rendered at 100×30, 60×20 and 40×10 over a seeded state database: each tab as a snapshot, the tab keys, `c` and `C`, the Yield, Rules, Stages and Lite tabs against what `status --verbose` and `--json` give for the same database, and a database of older runs whose missing measurements read as not recorded, never as zero |
| `tests/unit/tui/bundle.test.ts` | No Ink, React or Yoga in `dist/reviewkit.mjs`, plain commands without `dist/reviewkit-tui.mjs`, and a generous startup budget for `status` and `--help` |
| `tests/unit/tui/pty.test.ts` | The built TUI in a pseudo-terminal (`pty-driver.py`, python3): the alternate screen left on `q` and Ctrl-C with the terminal modes restored, `$EDITOR` at `path:line`, `NO_COLOR`, plain `reviewkit` with `TERM=dumb` or `CI`, escape sequences in review text never reaching the terminal, the start wizard from plain `reviewkit` in a repository with no review through to its last step, which starts nothing, and every screen (report, history, run progress, settings and doctor, the start wizard, and `?` on each) on a finished run and a run still going that the CLI made. Skipped, with a warning, where there is no python3 or pseudo-terminal |
| `tests/unit/review/agent-guide.test.ts` | Handing a review to your agent (#158): the prompt for a finished and a delivered run (absolute and relative paths, a file the workspace lost, a quoted path, the CLI, the skill line), `--with-report`, the refusal without a report; the guide's version, every `reviewkit` command it names existing with its flags, the lifecycle it forbids, and its rules; the skill only pointing at the guide; whether the skill is installed: missing, a link, a copy, another version's, the plugin's |
| `tests/unit/install/install.test.ts` | The installer's plan, and a full install, re-run, change and uninstall, all in a temp folder; the reviewkit skill offered, declined and removed by a re-run (#158) |

The sample config in `tests/fixtures/review-config.json` exercises every config field: extra path kinds, signal rules, a mobile root and revert check runner overrides.

**Never test against the real home folder, or this checkout's `.git`.** Tests that touch the state database set `REVIEWKIT_STATE_DB` to a temp file, and run in temp repositories. Anything that installs points every target at a temp folder, through the variables in `architecture.md`, "Installer". A test command once pointed the installer at the real folders instead.

**Scripts that need a repository** (`run start`, `revert-check`, `check config`) are checked by running them on a real repository, and cleaning up afterwards with `reviewkit cleanup <N>`. Use an open PR: in a repository that merges with merge commits, a merged PR's head is already in the base, so its diff is empty.

**A change to reading the host logs is measured.** `pnpm exec tsx scripts/dev/bench-logs.ts --bundle <old dist/reviewkit.mjs> --bundle dist/reviewkit.mjs` writes about 400 MB of synthetic Claude Code and Codex logs in a temp folder (`--mb` to change it), seeds a run with a token budget, and prints a table of the wall time and peak RSS of `next <run> --json`, `status <run> --verbose` and `status <run> --verbose --json` (the TUI's measurement), with no log cache, a warm one, and after `--append-mb` were appended. Extract an older bundle with `git archive <commit> dist | tar -x -C <dir>`. The folder is deleted afterwards unless `--keep`.

**A routing change is replayed before it ships.** `pnpm exec tsx scripts/dev/replay-routing.ts --repo <checkout> --runs <export.json>` routes each run in a `reviewkit status --json --all-repos` export that belongs to that checkout again, and prints a table of its recorded automatic level and reason next to the current router's. `--first-parent <n>` and `--commits <n>` replay a checkout's own history instead, against the router before #120. The commits must be in the checkout: fetch them first.

**Errors** print one line, `reviewkit: <message>`, and exit 1. Set `REVIEWKIT_DEBUG=1` to print the stack trace as well.

## Changing a skill

The skills are prose. A review is still the real test, but `reviewkit check trace <run>` checks afterwards the rules that show in the agents' logs (below, "Checking a review's logs").
- **Compact output.** `skills/review-pr/output-rules.md` is included as `output.rules` in every stage spec, including report. Required explanation and machine-read tables remain; empty optional report sections are omitted.
- **Conditional references.** Stage specs keep common work in SKILL.md. Open references only when their named condition applies: direct calls, mobile changes, revert environment failures, incremental consolidation, nonempty verification, resume, headless launch, a utility request, or a commit, range or uncommitted target. Only the report and Lite read `finding-examples.md`.
- **One source of truth.** A stage's logic lives in its `SKILL.md`. The CLI stage spec points at it; workers are generic. `categories.md` is the single definition of the finding categories.
- **Mechanical rules beat prose rules.** Agents reliably downgrade findings to softer buckets late in a long session. When a rule matters, make a script check it, as `check report` does for the removed-behaviour count.
- **Keep the plan blind.** Nothing may read the PR's tests before `plan.md` exists. That's why the plan runs first in the main session. `check trace` reports a read that breaks it.
- **Project-specific knowledge goes in `.reviewkit/project.md`,** never in a skill. The skills stay generic, with defaults that work when the file is missing.
- **A new skill folder** is installed with no change elsewhere: the installer links every `skills/*/SKILL.md` folder (`skillsInRepo` in `scripts/install/plan.ts`), and the plugins ship `skills/`. A public entry point needs an `agents/openai.yaml`.
- **The reviewkit skill stays a pointer.** What the agent you hand a review to may do lives in `agentGuide` (`scripts/review/agent-guide.ts`), which `reviewkit guide agent` prints; `skills/reviewkit/SKILL.md` only says to run it. Change the guide, not the skill, and `agent-guide.test.ts` checks every command it names.

## Checking a review's logs

`reviewkit check trace <run>` reads the run's Claude Code and Codex session logs, the same logs and the same part of them as `reviewkit status --verbose`, and lists each tool call in time order with the paths it read or wrote. Each rule is a small function over that list (`scripts/review/trace-check.ts`):

| Rule | Fails when |
| --- | --- |
| `blind-plan` | Any agent reads `tests.diff`, or a file the project's config classifies as a test, before `plan.md` is written (or, if the write isn't seen, before plan is marked done or submitted) |
| `blind-paraphrase` | `intent.md` was read before `explain.md` was written with its `## What the diff does` section and a description under it. Where depends on explain's stage spec: with `subagent`, reads in the explain subagent's log; with `inline`, reads in the coordinator's calls, whatever stage it was on, since inline explain runs before plan. Reads by subagents of other stages don't count, and neither does `reviewkit` writing the file; a skipped explain isn't checked. A heading alone is an outline and doesn't count. A shell write counts by the text it writes (a heredoc, `printf` with its format applied, or `echo`), not its command line; a copy into `explain.md` isn't followed |
| `subagents` | Explain's or nearby's stage spec said `subagent`, and no subagent opened the stage's skill or wrote its output; the coordinator did that work itself; or the coordinator read the output (`explain.md`, `nearby.md`, `issues/*.md`) before the subagent's log ended. The spec is read from `stage spec` (JSON or its one-line text), or from the spec inside the reply `work` or `submit` printed with its claim, including Codex's wrapped outputs. A stage the coordinator ran inline and explained with `submit … --inline-reason "<why>"` is still a violation, reported once with that reason |
| `no-polling` | The coordinator runs `sleep` or `watch`, or makes the same call three times in a row. Codex's wait for its agents is the completion event, not polling |
| `worker-lifecycle` | A subagent runs `reviewkit stage begin`, `done` or `fail`, `work` or `submit` |
| `outside-workspace` | Headless runs only: a shell redirect, `tee`, a patch or a file tool writes outside the run's workspace (#105). A relative path counts from the directory the log gives for the call (or a Codex call's `workdir`), else the workspace, and follows a `cd` in the same command line. Anything under `~`, `~user` or `$HOME` counts as outside; a path built from another variable, or after a `cd` that can't be followed, isn't reported. `/dev/null`, `/dev/stdout`, `/dev/stderr`, `/dev/tty` and `/dev/fd/N` aren't files; `/dev/shm/x` is |

It prints the violations and exits 1 when there are any. `--json` gives them with the call counts and the stages checked for subagents. Run it after a review that changed a skill, and on a review that went wrong.

What it can't see:
- **Paths built at run time.** Shell commands are split, not run: a path in a variable, a glob, or a script the agent wrote and then ran is missed. A Codex code-mode `exec` script is read only for the `cmd` string literals it passes to `tools.exec_command`; a command it builds at run time is missed. Reads through tools it doesn't know aren't counted. A whole-PR read that names no path, such as `git diff <base> <head>` or `gh pr diff` with no `--` paths, includes the tests but isn't counted as a test read.
- **Calls the host doesn't log.** Subagents a host logs nowhere, and logs pruned or never written, leave holes. A run whose logs are gone can't be checked.
- **Expectations without a spec.** Each stage's mode is taken from the stage spec output in the coordinator's log, of which only the start is kept. A log without that output, or one cut before `execution.mode`, checks neither the stage's subagent nor an inline explain's paraphrase. A stage run inline because the host couldn't spawn one is always reported; the stated `--inline-reason` is for a person to judge.
- **Intent read some other way.** An inline explain's paraphrase is checked against reads of `intent.md` by path. The intent seen through a whole-workspace read (`grep -r` on the run folder), a spec or prompt that quotes it, or a person's message isn't counted.
- **What the agent understood.** It checks order and who did what, not whether a plan or a finding is any good. That still needs a review.

## Reporting a miss

When a bug the review should have caught turns up later, record it:
- the PR;
- the bug;
- which stage should have seen it;
- why it didn't.

Misses are what tune the planner and explainer. A rule specific to one library or pattern is only added once misses like it recur; otherwise the skills overfit.

## House style for these docs

These docs follow the same rules throughout:
- **One topic per file.** kebab-case filenames, flat under `docs/`, each listed once in `docs/README.md` with a one-line hook.
- **Open with who it's for.** One H1, then a short paragraph or a `> **Audience:**` blockquote saying what the doc covers and who should read it.
- **Section order,** keeping only what applies:
  1. what it is;
  2. the pieces;
  3. how it works;
  4. rules;
  5. how to change it;
  6. not covered yet;
  7. tests.
- **Prose:**
  - Short declarative sentences.
  - Bold a term the first time it's defined.
  - Paths in backticks.
  - Tables for matrices, bullets for lists.
- **No copied lists.** Link the source file instead: the built-in path patterns live in `scripts/review/paths.ts`, the config type in `scripts/review/config.ts`.
- **Date decisions,** and say where they came from.
- **Fix docs in the same change.** A change to a script, a skill or the installer updates the doc that describes it, in the same commit.

## Not covered yet

- **JavaScript and TypeScript repositories only.** Nothing outside them has been tried. The path rules already recognise test files in other languages (`paths.ts`), but the revert check can't run their tests.
- **The revert check runs JS/TS runners only:** vitest, jest, node:test, mocha, bun test, and JUnit commands. Tests in other languages are listed as not revert-checked, and the auditor reasons about them by hand (`revert-check.md`).
- **Execute** follows each project's `## Running the app` notes. The manual checklist and worktree preparation work without notes; deferred field measurements are tracked in [the #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **`reviewkit post` and `reviewkit issue`** are tested against a stand-in for `gh api`; they haven't posted on a real PR or filed a real issue yet.
- **The installer's prompts** have only been exercised through `--yes` and `--dry-run`, not interactively.
- **`reviewkit init`**: the review-init skill has been followed by hand on one repository; `reviewkit init` hasn't started it in a real agent session yet.
- **Live plugin-host reviews** still need a manual smoke test in Claude Code and Codex; automated checks exercise the committed bundle, both host specs, installer migration, package paths and quiet hook behavior.
- **`reviewkit check trace`** has been run on the logs of live headless reviews on both hosts (the measurements in #88 and #92), and its rules are tested on the hand-written logs in `tests/fixtures/traces/`. It hasn't been run on an interactive plugin-host review yet.
- **`reviewkit status <run> --verbose`** has been checked against a real Claude Code log and against synthetic review logs. Its Codex reader follows Codex's rollout format (cumulative `token_count` events). It counts the guardian session `codex exec` approves commands through (`source.subagent.other = "guardian"`) as role `guardian`, linked to the review by a parent thread id, else by working directory and time. The guardian link and the stage attribution fix of #86 were checked on the live headless Codex reviews measured in #88; an interactive Codex review hasn't been measured yet.


## Plugin releases

Keep `package.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and the Claude marketplace entry on the same version. Rebuild the committed bundle. Validate in Claude Code with `claude plugin validate .`, then run a review through `/reviewkit:review`. In Codex, install from the repo marketplace in the desktop app and run `$review`. Check a generic explainer/scout, edit its host model in settings, and verify that the next spec selects it without reinstalling. Finish a headless draft with `reviewkit run finish` and confirm a declined post sends nothing.
