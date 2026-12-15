# Architecture

A map of ReviewKit's pieces, where each lives, and how they fit together.

## What it is (and is not)

ReviewKit is **instructions plus scripts**:
- **Skills** (Markdown) tell an agent how to run each stage.
- **Scripts** (TypeScript), called through one command, do everything that must be exact: diffs, path classification, the revert check, report validation, cleanup.

It is not a service, a CI check or a bot. It runs in your own Claude Code or Codex session with your `gh` login, and nothing leaves your machine without your yes.

## The pieces

| Path | What it is |
| --- | --- |
| `skills/review-pr/headless.md` | What the headless launcher's sessions follow: the `work`/`submit` loop (Deep) or one stage per session (Lite, Standard) |
| `skills/review-report/` | Report consolidation. Closeout has no skill: `run finish` and delivery do it |
| `skills/review-pr/categories.md` | Finding categories, the evidence bar, comment format. Read by every stage that writes findings |
| `skills/review-pr/finding-examples.md` | Worked examples and caps, read only by the report and Lite |
| `skills/review-{plan,explain,nearby,audit,execute,handoff}/` | One stage each |
| `skills/review-init/` | Drafts `.reviewkit/` for a repository; started by `reviewkit init` |
| `skills/reviewkit/` | For the agent you hand a finished review to ([your-agent.md](your-agent.md)). It only says to run `reviewkit guide agent` |
| `skills/*/agents/openai.yaml` | Makes each skill invocable in Codex |
| `scripts/review/stage-spec.ts` | Stage specs: output contracts and model routing per host |
| `scripts/review/profiles.ts` | One run profile per purpose and level: stages, skills, inputs, limits, instructions, history rules and report profile (`report.ts` for code reviews, `testing-report.ts` for QA). Every other module asks it instead of checking purpose or level ([Run profiles](#run-profiles)) |
| `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` | Host manifests and marketplace catalogs |
| `hooks/` | Quiet SessionStart setup |
| `bin/reviewkit` | The command every skill runs: plain `node` on the bundle |
| `dist/reviewkit.mjs` | The scripts bundled by `pnpm build`. Committed, so a review needs no `node_modules` |
| `dist/reviewkit-tui.mjs` | The TUI bundle, loaded only by `reviewkit ui`. Committed |
| `scripts/review/` | The scripts (below) |
| `scripts/tui/` | The TUI, in Ink and React ([tui.md](tui.md)): `index.tsx` (entry), `app.tsx` (screen stack and sidebar), `screens/`, `components/` (shell, panes, command palette), `theme.ts`, `clipboard.ts`, `notify.ts` (the bell and desktop notification when a watched review finishes), `targets.ts` (what the start wizard lists), `settings-form.ts`, `model.ts` (view model over `review.json`), `source.ts` (database access and CLI child processes), `run-commands.tsx`, `history.ts`, `progress.ts`, `start.ts`, `start-preview.ts` and `plan-load.ts` (start wizard; `plan-load.ts` is the plan path's limit, which `R` asks with too), `editor.ts`, `setup.ts` (settings and doctor), `devtools-stub.ts` |
| `scripts/install/` | The installer ([Installer](#installer)) |
| `install.sh` | Run from the install line: fetches `~/.reviewkit` at the newest release tag. From a checkout: checks prerequisites and starts the installer; `--update` first moves the checkout to the newest release |
| `templates/pull_request_template.md` | The PR template ReviewKit ships ([pr-template.md](pr-template.md)) |
| `.github/pull_request_template.md` | ReviewKit's own copy, kept identical by `tests/unit/review/pr-template.test.ts` |

Skills call `reviewkit` by name, not by path: the coordinator puts its installation's `bin/` on PATH, and stage specs give workers the absolute launcher path.

## Scripts

| Command | Script | What it does |
| --- | --- | --- |
| `reviewkit run start [<N> \| --commit <rev> \| --range <base>..<head> \| --uncommitted [--staged] [--intent <line>]] [--lite\|--standard\|--deep] [--qa] [--full] [--join\|--replace\|--replace-run <run>] [--post] [--host claude\|codex] [--exclude <glob>]…` | `run-start.ts` | Sets up a run for a PR, commit, range or uncommitted work: fetches or pins the target under `refs/review/`, records the run and writes its inputs. With no target: the branch's open PR, else uncommitted work, else the branch's commits. A PR with a finished review gets an incremental review unless `--full`. Also settles unfinished runs ([Delivered runs](#delivered-runs-finish-wait-or-expire)), cleans closed PRs' workspaces and applies retention. `--post` adds posting as a task for later |
| `reviewkit run cancel <run>` | `run-start.ts` | Cancels a run, keeping its work |
| `reviewkit run drive <run> [--host claude\|codex] [--confirm] [--take-over] [--json]` | `headless.ts`, `run-lifecycle.ts` | Runs a set-up review to its report with the person's own Claude Code or Codex, through the headless launcher's sessions. The run stays interactive. Standard runs execute after the launcher installs the PR's app worktree (once the repository allowed PR code); Deep skips it. Once the report is done it records the hand-off begun and done under its own claim, with no agent, then prints `closeout`'s "Waiting for you" line for checks left (`waiting` with `--json`). Agent output goes to `agent.log`. `--confirm` confirms a waiting estimate; `--take-over` takes a run someone is partway through. At a spent budget with optional work left it stops and leaves the run waiting for `reviewkit budget`'s answer (`waiting_for = 'budget'`), then runs it on. Refused in CI without an API key |
| `reviewkit run handoff <run> [--stop] [--host claude\|codex] [--json]` | `handoff-drive.ts`, `handoff-state.ts`, `handoff-prompt.ts` | Gets the app of a delivered review running with test data for manual testing (the TUI's `H`): the launcher prepares the app worktree, an unguarded session starts the app detached, creates logins, seeds each check and appends "Prepared environment" to `checklist.md`. No stage and no change to the report. The app stays up until `--stop` (or `reviewkit cleanup`). Writes `handoff.json` in the workspace |
| `reviewkit run finish <run>` | `run-finish.ts`, `finish-refusal.ts` | Finishes a delivered review or headless draft that's ready, with what it left undone. Renders `report --final`, records usage and finding statuses. Never posts or files |
| `reviewkit work <run> --host claude\|codex [--stage <stage>]` | `work.ts` | Claims a ready stage and returns its spec and evidence ledger, or says why nothing can begin ([Coarse operations](#coarse-operations-work-and-submit)) |
| `reviewkit submit <run> <stage> --attempt <id> [--model <id>] (--host claude\|codex \| --no-claim)` | `work.ts`, `settle.ts` | Checks a claimed stage's output, completes it, then claims the next stage. After the report, settles the delivery |
| `reviewkit next <run> [--json]` | `stage.ts` | The stages that can begin now, or `done`. Also the budget checkpoint |
| `reviewkit stage begin\|done\|fail <run> <stage>`, `stage skip <run> <stage>… --reason <why>` | `stage.ts` | Moves a run through its stages, refusing steps out of order. `done` and `fail` take `--attempt <id>` |
| `reviewkit status <N\|run> [--json]` | `stage.ts`, `timings.ts`, `actions.ts` | A PR's runs, stages, disposition and timings, then the actions people took after each report |
| `reviewkit finding add <run> --json` | `findings.ts` | Records one finding or a JSON array of them from stdin ([Recording findings](#recording-findings)) |
| `reviewkit finding file <run> <id>… [--reason <text>]`, `finding dismiss <run> <id>… --kind contradicted\|decided\|not-worth-it [--reason <text>]`, `finding reopen <run> <id>…`, `finding status <run\|pr\|target> [--json]` | `findings.ts`, `lifecycle.ts`, `actions.ts` | Records, undoes or shows the reviewer's decisions on findings, for a run or merged across a target's runs ([finding-lifecycle.md](finding-lifecycle.md#one-review-per-target)) |
| `reviewkit revert-check <run>` | `revert-check.ts` | The revert check ([revert-check.md](revert-check.md)). `revert-job.ts` decides when `work` starts it |
| `reviewkit report <run> [--final\|--show]` | `report.ts` | Renders the Markdown and JSON from the run's findings. `--show` reads a finished report from the database |
| `reviewkit check review <run\|file>` | `check-review.ts` | Validates a review against the spec, and a run's rendered pair |
| `reviewkit check report <run> [--final\|--trivial]` | `check-report.ts` | Validates `report.md` ([the-report.md](the-report.md)) |
| `reviewkit settings` | `settings.ts` | Prints which optional stages run here |
| `reviewkit check config [--json] [--config <file>] [--notes <file>]` | `check-config.ts` | Validates a project config and notes ([configuration.md](configuration.md#reviewkit-check-config)) |
| `reviewkit status <run\|N> --verbose [--line\|--json] [--record]` | `stage.ts`, `usage.ts`, `logs.ts`, `attribution.ts`, `usage-format.ts` | The run's stages, then token counts. `--json` and `--line` print only the counts; `--record` saves them |
| `reviewkit check trace <run> [--json]` | `trace-check.ts` | Checks a run's session logs against the review's rules ([development.md](development.md#checking-a-reviews-logs)) |
| `reviewkit compare <run> <run> [--rates <file>] [--json]` | `compare.ts` | Compares two finished reviews |
| `reviewkit compare --pairs [--all-repos] [--json]` | `compare.ts`, `pairs.ts`, `stats-export.ts` | Compares runs of the same head reviewed more than once ([review-comparison.md](review-comparison.md#pairs-of-runs-of-one-head)) |
| `reviewkit status [--verbose\|--json\|--csv runs\|stages\|findings] [--since <date>] [--pr <N>] [--all-repos]` | `stats.ts`, `stats-export.ts`, `lifecycle.ts`, `stage-yield.ts` | Summarizes finished reviews, or exports them as JSON or CSV ([stats-export.md](stats-export.md)): finding outcomes, yield per stage, routing and Lite misses (`lite-misses.ts`) |
| `reviewkit evidence add <run> --json`, `evidence list <run> --stage <stage> [--environment <text>] [--json]`, `evidence resolve <run> <id> --stage <stage> --by <id> [--environment <text>]` | `evidence.ts` | The evidence ledger: records what a stage established, lists what a stage may reuse, closes unchecked work ([budgets.md](budgets.md)) |
| `reviewkit budget <run> [--json]`, `budget <run> --continue <tokens>\|--finish` | `budget.ts` | Shows a run's token budget, raises it, or stops optional work ([budgets.md](budgets.md)) |
| `reviewkit cleanup [<N>…] [--all] [--dry-run]` | `cleanup.ts` | Removes PR workspaces, refs, local apps and unfinished runs ([Cleanup](#cleanup)) |
| `reviewkit cleanup <N> --history`, `cleanup --retention [--dry-run]` | `cleanup.ts` | Deletes finished reviews by PR or by retention policy |
| `reviewkit cleanup --trim <run> [--keep-review\|--keep-audit [--keep-execute]]` | `cleanup.ts` | Trims one run's folder |
| `reviewkit status [<N>\|<run>] [--json]` | `stage.ts` | With no argument, the finished reviews kept for this repository; with one, that PR's runs |
| `reviewkit cleanup --purge [--history] [--dry-run]` | `purge.ts` | Removes everything ReviewKit created for this repository, and the log cache. `--history` also removes finished runs |
| `reviewkit root` | `cli.ts` | Prints where ReviewKit is installed |
| `reviewkit headless-guard` | `bash-guard.ts` | Headless Claude's `PreToolUse` hook: refuses Bash calls that could write files or chain commands |
| `reviewkit ui [<run\|pr>]` | `scripts/tui/` | The terminal UI ([tui.md](tui.md)). Plain `reviewkit` in a terminal opens it too |
| `reviewkit init [--update] [--host claude\|codex]` | `init.ts` | Sets a repository up with an agent ([configuration.md](configuration.md#reviewkit-init)). Needs a terminal |
| `reviewkit manual <run> [<check-id> --result pass\|fail\|skip [--note <text>]] [--json]` | `manual.ts` | Lists a run's manual checks, or records one's result, without editing the run's files ([the-report.md](the-report.md#after-the-review)) |
| `reviewkit post <run> [<finding-id>…] [--confirm <token> \| --decline] [--json]` | `post.ts` | Previews the PR comment and a token; `--confirm <token>` posts exactly that, once, and marks its findings filed; `--decline` drops a requested post ([finding-lifecycle.md](finding-lifecycle.md#posting-to-the-pr)) |
| `reviewkit issue <run> [<draft>] [--confirm <token> \| --decline] [--json]` | `post.ts` | Lists issue drafts or previews one with a token; `--confirm <token>` files it once; `--decline` drops it |
| `reviewkit guide agent`, `guide run <run> [--with-report]` | `agent-guide.ts` | Hands a review to your own agent ([your-agent.md](your-agent.md)). `guide agent` prints the agent's rules; `guide run` prints the prompt for one run |
| `reviewkit doctor [--json]` | `doctor.ts` | Checks this machine and repository are ready, including the reviewkit skill and whether each host bills a plan or an API key (`auth-path.ts`, [who pays](../README.md#who-pays-for-a-review)) |
| `reviewkit update [--check]` | `update.ts` | Moves a managed install to the newest release tag through `install.sh --update`, refusing while a review runs; `--check` reads the newest tag with `git ls-remote`. The same check, cached a day in the data folder, feeds doctor and the TUI's Home |
| `reviewkit render <review.json> [--out <file>]`, `closeout <run\|review.json>` | `delivery.ts` | Renders a `review.json` without the database, and prints the closeout: verdict, asks, report path ([review-spec.md](review-spec.md)) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review [--out <file>] [--publish]` | `adapters.ts` | SARIF, a neutral check or a pending inline review ([review-spec.md](review-spec.md#delivery-adapters)) |
| `reviewkit prepare <run> [--install]` | `prepare.ts` | Prepares a pinned manual-testing worktree, optionally with dependencies ([running-the-app.md](running-the-app.md)) |
| `reviewkit stage spec <run> <stage> --host claude\|codex [--json]` | `stage-spec.ts` | A stage's spec: what to read and write, and with which model |
| `reviewkit finding update <run> <id> --json`, `finding remove <run> <id>` | `findings.ts` | Revises or removes one finding |
| `reviewkit finding resolved <run> [--json]` | `findings.ts`, `lifecycle.ts` | The PR's earlier findings this run no longer raises |
| `reviewkit revert-check [--base <rev>] [--head <rev>] [--keep] [--database-url <url>]` | `revert-check.ts` | The revert check between two commits, outside a run |
| `reviewkit settings init`, `settings set --json` | `settings.ts` | Creates personal settings if absent; applies a patch from stdin ([configuration.md](configuration.md#your-settings)) |
| `reviewkit help [agent \| --all] [<command>]` | `cli.ts` | Lists the commands a person types; `agent` lists the plumbing, `--all` both |

`reviewkit help` lists only the commands a person types; `reviewkit help agent` lists the plumbing (the lifecycle API, the headless hook, delivery). `COMMAND_REGISTRY` in `cli.ts` gives every command, subcommand and form exactly one audience, `user` or `agent`.

Library modules, without a command:
- **Diffs and routing:** `paths.ts` (path kinds), `signals.ts` (facts from a diff), `routing-signals.ts` (change regions and lines), `mechanical.ts` (mechanical renames), `depth.ts` (the level), `path-rules.ts` (`project.md`'s path sections), `shared-paths.ts` and `workspaces.ts` (shared code and units), `scope.ts` (expected paths).
- **Review inputs:** `config.ts` (`.reviewkit/config.json`), `review-rules.ts` (rules that apply), `settled.ts` (what isn't raised again), `context-limits.ts` (payload caps, caller ranking), `estimate.ts` (token estimates), `rates.ts` (rates files).
- **Report content:** `review-content.ts` (what `review.json` carries), `reading-guide.ts`, `manual-checklist.ts`, `fast-approval.ts`, `verification.ts` (which models may verify), `testing.ts` (QA mode), `finding-text.ts`, `safe-text.ts` (strips escape and invisible characters from anything shown or sent).
- **Runs:** `runs.ts` (the stage model, pure), `target.ts` (a run's target and key), `fingerprint.ts` (a finding's identity across runs), `settle.ts` ([Delivered runs](#delivered-runs-finish-wait-or-expire)), `actions.ts` (the action log), `skip-reasons.ts`, `stage-outputs.ts`, `timings.ts`, `pr-code-consent.ts` (whether a repository allowed reviews ReviewKit runs to run its PR code, kept in the config folder. The audit, explain and report sessions can't write it; the execute session has a free shell and could.
- **Run start**, split by step: `start-target.ts` (target and PR text), `start-diff.ts` (diffs and baseline), `start-routing.ts` (level and up-front skips), `start-workspace.ts` (the stage inputs). `start-plan.ts` (`planReview`) runs the first three; the TUI's start preview calls it too, writing nothing.
- **Records** (SQLite): `db.ts` (schema, migrations, `transaction`), `run-records.ts` (the `Run` record), `run-lifecycle.ts` (every run and stage transition), `history.ts` (usage, estimates, finished runs, retention, purge).
- **Usage:** `logs.ts` (reads host session logs), `log-reduce.ts` (keeps only what attribution needs), `log-cache.ts` (parses each log once), `attribution.ts` (which calls belong to which stage), `usage-format.ts`, `usage.ts`, `shell.ts` (parses command lines), `overview.ts` (the TUI's Usage screen).
- **Test runners:** `runners.ts` (adapters), `revert-verdicts.ts`, `package-manager.ts`.
- **Helpers:** `args.ts`, `tool-root.ts`, `repo.ts`, `run-context.ts`, `json.ts`, `markdown.ts`, `spawn.ts`, `process-group.ts`, `log-tail.ts`, `headless-line.ts` (a launched session's first prompt line), `unchecked-note.ts` (the report's "Not checked" note), `app-prepare.ts` (a driven run's app worktree and install), `app-sweep.ts` (what execute leaves running there), `self.ts`, `proc.ts` (every git and gh call).

Modules that decide things are pure, so they're unit-tested directly.

### How a command runs

- `bin/reviewkit` finds the clone and runs `node dist/reviewkit.mjs "$@"`. `dist/reviewkit.mjs` is `scripts/review/entry.ts`, which runs `cli.ts`, bundled with esbuild.
- **One table of commands.** `COMMANDS` in `cli.ts` holds each command's usage, summary, audience and options; `reviewkit help` and `COMMAND_REGISTRY` come from it. Flags are parsed strictly: an unknown flag exits 2.
- **Each command is a module exporting `main(args)`.** `cli.ts` imports only the command it runs. No `import.meta.url` entry checks: in one bundle they'd all be true.
- **The TUI is a second bundle** (`scripts/build.mjs`), so other commands don't pay for loading it. It changes state only through the CLI's own functions or child processes, and draws all review text through a sanitizer, since agents write that text from untrusted code.

## Review runs

Each review is a **run**, recorded in a database. Its id is `<N>-<seq>`, such as `42-3` (PR 42, third run); other targets use `<key>-<seq>`.

- **Targets** (`target.ts`): a PR (`pr-<N>`), a commit (`commit-<sha12>`), a range (`range-<base12>-<head12>`) or uncommitted work. The key names the folder `.review/<key>/` and the ref `refs/review/<key>`.
- **One active run per target, base and head**, enforced by a unique index. `--replace` replaces the run for the same comparison; `--replace-run R` names one. `reviewkit run cancel R` abandons a run but keeps its findings and usage.
- **Ownership.** Only the launcher (`run drive`) owns a run. It holds a lease and passes its id to its agents as `REVIEWKIT_SESSION`; every lifecycle step checks it, so a stale worker can't settle a resumed run. `reviewkit run drive R` resumes an interrupted one. Interactive runs belong to no session.
- **Stages.** Each run has eight stages (`STAGES` in `runs.ts`), each `pending`, `running`, `done`, `failed` or `skipped`. What each needs first (`PREREQUISITES`):

  | Stage | Needs done or skipped first |
  | --- | --- |
  | plan | nothing |
  | explain | nothing: a background explainer starts beside the plan |
  | audit | plan: it is written before anyone reads the PR's tests |
  | execute | plan, audit: a run without an audit (QA) executes from the plan |
  | nearby | explain, audit, execute |
  | report | plan, explain, audit, execute, nearby |
  | handoff | report |
  | finish | report, handoff |

  `stage done` needs the stage's output file and records its hash. Plan, report and finish can't be skipped. `run start` records up-front skips (profile and settings) as stage rows. Once `finish` is done the run is frozen, and later incremental runs build on it.
- **Stale.** A run is stale once a newer run of the same PR exists.

### Delivered runs: finish, wait or expire

Closeout (`finish`) is no session's stage. Delivery, `reviewkit run finish`, the TUI's `F` and the sweep close runs out, all through `finishRun` in `run-finish.ts`.

- **On delivery.** When `submit` leaves only closeout, the run is finished at once: final report, usage, finding statuses. Anything left undone (a hand-off) is named in the reason. Only a final report that won't render leaves the run waiting for the reviewer.
- **The sweep.** Every start and a plain `reviewkit cleanup` run `sweepRuns`. A run waiting or idle for `retention.unfinishedDays` (default 7), or whose PR closed or moved on, is settled: a delivered review or headless draft is finished with what it left undone; anything else is abandoned as `stale`. `cleanup --dry-run` and `doctor` list what it would do.
- **Later tasks don't hold a run open.** Pending manual checks, unfiled issue drafts and a requested post are tasks, done with `reviewkit manual`, `issue` and `post` on a delivered or finished run. `closeout <run>` lists them. A draft or post can be declined.
- **Driven runs.** `run drive` records the hand-off done itself after the report, on every path to letting go of the run (a re-drive past the report too), so delivery settles it as any other. At Standard it also runs execute (and QA, at Standard): after the audit, the launcher makes the app worktree and installs into it with install scripts on (`app-prepare.ts`), then starts execute's session, which follows the project's notes to start the app and probe it. That session has no host sandbox and keeps no Bash guard. When it ends, the launcher stops its process group and whatever else runs in the app worktree (`app-sweep.ts`). Deep skips execute in v1 ([#185](https://github.com/MBrunoS/reviewkit/issues/185)).

### Run profiles

What a run's purpose (code review or QA) and level decide is one `RunProfile` in `profiles.ts`, resolved from what the run recorded. Unknown levels and purposes fall back to safe defaults.

Each purpose is an entry in `BUILT_IN_PURPOSES`: label, whether it records code findings and counts as review history (`history.countsAsReview`, used in SQL through `reviewHistorySql()`), levels, stages, inputs, instruction and report. `levelTraits(level)` holds what a level alone decides.

Only `profiles.ts` and run start (`run-start.ts`, `start-*.ts`, the start wizard) may check a purpose or compare a level to a literal. `tests/unit/review/profile-lint.test.ts` enforces this on every other module.

**Adding a purpose** needs no change to the stage engine or history queries:

1. **The profile:** an entry in `BUILT_IN_PURPOSES` in `profiles.ts`.
2. **The report:** a `ReportView`, as `testing-report.ts` is QA's.
3. **The data contract:** its name in the `purpose` enum of `spec/review.schema.json`, plus any fields of its own (with a new `specVersion`).
4. **The skill text:** what its stages do differently, under `skills/`, and how a person asks for one.
5. **Starting one:** its flag in `cli.ts`, its option checks in `run-start.ts`, and its text in the start wizard (`scripts/tui/start.ts`).

`tests/unit/review/profile-new-purpose.test.ts` runs a purpose no module knows through the unchanged engine.

### The database

- **Where:** one per user, `$REVIEWKIT_DATA_DIR/state.db`, else `$XDG_DATA_HOME/reviewkit/state.db`, else `~/.local/share/reviewkit/state.db`. `REVIEWKIT_STATE_DB` overrides the path (the tests use it). It stays out of the config folder, which people sync.
- **Log cache:** `log-cache/` beside the database keeps the parsed, reduced host logs, so each measurement reads only what was appended. It holds commands and paths copied from the logs; deleting it is always safe. `cleanup --purge` deletes it.
- **Repositories:** keyed by the normalised `origin` URL, so every clone and worktree shares one key; without a remote, by the first root commit. Changing `origin` starts a new key.
- **Driver:** Node's built-in `node:sqlite`, so ReviewKit needs Node 22.13 or newer. WAL mode with a 5-second busy timeout; `transaction()` takes the write lock with `BEGIN IMMEDIATE`.
- **Tables:** `repos` holds repository keys. `runs` holds revisions, state and start-time settings. `stages` holds stage outcomes and models. `findings`, `review_records` and `artifacts` hold findings, finished review inputs and file hashes. `usage_collections` holds each measured run's usage breakdown. `evidence` holds the evidence ledger. `run_budgets` holds revised budgets and spend decisions. `finding_status` holds each finding's lifecycle and the reviewer's decisions. `usage` holds the samples estimates use. `run_estimates` holds each run's start estimate. `stage_outputs` holds what plan and audit produced. `run_timings` holds a run's time spans. `run_actions` holds person-facing actions after the report, with their origin. `targets` gives each non-PR target the negative number its runs are keyed by. `run_sequences` holds the last run number per target, so ids are never reused. `review_queue` holds the heads `watch` queued and reviewed. `pr_cleanup` holds the process cleaning up a PR.
- **Schema upgrades** use `PRAGMA user_version`. An unsupported version needs a matching ReviewKit or a new database.
- **Internal.** The schema can change between versions; the public contract is `review.json` ([review-spec.md](review-spec.md)).

### Recording findings

Pass one JSON object, or an array, to `reviewkit finding add <run> --json`. An array is all-or-nothing. The run must be active. Use a report category, a risk of `H`, `M` or `L`, a repository-relative path and 1-based inclusive lines at the reviewed head, a `quote`, the `rule`, and the `evidence`.

```sh
reviewkit finding add 42-1 --json <<'JSON'
{
  "category": "Should fix",
  "risk": "M",
  "path": "src/task.ts",
  "startLine": 12,
  "endLine": 12,
  "quote": "return save(task)",
  "rule": "Retry safety",
  "evidence": "Verify that retrying after a lost response creates only one task."
}
JSON
```

Sending the same finding again returns the existing row. An incremental run keeps a finding's ID when rule, path and quote match one finding of the previous run (`fingerprint.ts`).

## The review workspace

Each run writes to `.review/pr-<N>/runs/<seq>/` in the reviewed repository. `.review/` is listed in `.git/info/exclude`, so no tracked file changes.

| File | Written by | Read by |
| --- | --- | --- |
| `meta.json` | run start | everything: run id, base and head, baseline, excluded files, mechanical renames |
| `intent.md` | run start | plan, explain: PR title and description, linked issue text |
| `files.md` | run start | plan, explain: changed files by kind, with line counts, and excluded files |
| `source.diff` | run start | plan, explain: everything except tests, generated and excluded files |
| `tests.diff` | run start | audit only |
| `signals.md`, `callers.md` | run start | plan, explain |
| `mechanical.md` | run start, only when the diff has a rename | explain, audit, report, Lite |
| `comments.md` | run start, PR targets only | report and the verifier only: the PR's review threads and comments |
| `non-findings.md` | run start, from `.reviewkit/org/non-findings.md` | report and the verifier only |
| `plan.md` | plan | audit, nearby, report; the next incremental run |
| `explain.md` | explain | nearby, report, `check report`; the next incremental run |
| `nearby.md`, `issues/*.md` | nearby | report; drafts are offered for filing |
| `revert-check.md`, `.json` | revert check | audit |
| `audit.md` | audit | execute, report |
| `execute.md`, `probes/` | execute | report |
| `checklist.md` | report renderer; hand-off and reviewer add to it | the reviewer and the final render; kept after trim |
| `app-preparation.json` | `prepare` | hand-off and cleanup |
| `app.pids` | execute, hand-off | cleanup ([running-the-app.md](running-the-app.md)) |
| `report-prose.json` | coordinator | the report renderer |
| `report.md` | report renderer | you and the next incremental run |
| `review.json` | report renderer | consumers of the [review spec](review-spec.md) |

`cleanup --trim <run> --keep-review` keeps `report.md`, `review.json`, `plan.md`, `explain.md` and unfiled issue drafts. An incremental run copies its baseline's report and review from the database.

## Installer

`scripts/install/` has three layers, so the decisions can be tested without a terminal:

| Layer | File | Does |
| --- | --- | --- |
| Prompts | `main.ts` | Asks the questions, or reuses the last answers (`--yes`, or no terminal) |
| Plan | `plan.ts` | Turns answers into skill and command links and settings setup |
| Apply | `apply.ts` | Writes the plan and records each file in the manifest |

- **Links.** The manual installer links skills and the command into the clone.
- **Settings.** SessionStart and the installer run `reviewkit settings init`; settings survive uninstalls.
- **The manifest.** `install.json` tracks what the installer owns. A re-run removes what you deselected; `--uninstall` removes the rest.
- **Only our own files.** A file is replaced or removed only if it's still a link into the clone or unchanged since we wrote it.

Target folders, and the variables that redirect them (the tests use these):

| Target | Default | Variable |
| --- | --- | --- |
| Claude Code skills and agents | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex agents | `~/.codex` | `CODEX_HOME` |
| Codex skills | `~/.agents/skills` | `REVIEWKIT_AGENTS_SKILLS_DIR` |
| The `reviewkit` command | `~/.local/bin` | `REVIEWKIT_BIN_DIR` |
| Settings and manifest | `~/.config/reviewkit` | `REVIEWKIT_CONFIG_DIR`, or `XDG_CONFIG_HOME` |

## Isolation and safety

- **Your checkout is never touched.** The PR is fetched into `refs/review/pr-<N>`, source is read with `git show` at the run's recorded head, and the revert check uses a temporary worktree.
- **Never your dev database or `.env`.** Execute and the hand-off use a throwaway database and skip the checkout's `.env`. `--database-url` refuses non-local hosts.
- **Nothing reaches GitHub without you.** `reviewkit post` and `reviewkit issue` print the exact text first and send only with `--confirm <token>` for that text. A changed text or used token is refused, and a send whose answer was lost is checked on GitHub before retrying.
- **No browser.** The agents never drive one.

## Cleanup

- Every start, and a plain `reviewkit cleanup`, first settles unfinished runs ([Delivered runs](#delivered-runs-finish-wait-or-expire)), then removes closed PRs' folders, refs, local apps and unfinished runs. Starts list open PRs at most every six hours; `reviewkit cleanup` does it any time. A closed PR with a still-running run keeps its folder.
- `reviewkit cleanup <N>` cleans one PR; add `--history` to delete its finished runs.
- Finished reviews stay in the database unless retention removes them ([Review retention](configuration.md#review-retention)). Retention needs a complete list of open PRs.
- A PR folder records which database its runs are in (`.review/pr-<N>/.state-db`). Cleanup against another database leaves it alone, except `reviewkit cleanup <N>`.
- `reviewkit report <run> --show` renders a finished review from the database.

To remove everything at once, in every worktree of the repository:

```bash
reviewkit cleanup --purge --dry-run   # list only
reviewkit cleanup --purge             # remove files, refs, worktrees and unfinished runs
reviewkit cleanup --purge --history   # also remove this repository's finished runs, with their usage and findings
```

`cleanup --purge` affects only the current repository's records, plus the shared log cache. A review running elsewhere breaks if you purge.

## Plugin dispatch contract

`reviewkit stage spec <run> <stage> --host claude|codex --json` returns version 1 of a stage's spec: run, base and head, absolute workspace and CLI paths, execution mode, model and effort, limits and token budget, evidence ledger commands, skill path, inputs and output contract. It reads settings on every request and changes no state.

`next` and `work` use the dependency graph in `runs.ts`; a plugin never duplicates it. The coordinator owns the lifecycle (`work`, `submit`, `stage begin/done/fail`); workers never call it. The coordinator starts subagent workers before inline work, and waits on completion events, not polling. A host that can't run a worker on the requested model runs the stage inline and says so. GitHub writes always need explicit, text-specific confirmation.

Packaging references: [Claude Code plugin reference](https://code.claude.com/docs/en/plugins-reference), [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins).

### Coarse operations: work and submit

The coordinator drives a review with two calls per stage. The fine-grained commands (`next`, `stage spec`, `stage begin`, `evidence list`, `stage done`) remain for manual use.

| Owner | What it does |
| --- | --- |
| Host agent | Starts each call, dispatches workers, does the analysis, talks to the reviewer, approves external actions |
| CLI, inside a call | State transitions, ownership checks, the budget checkpoint, stage order, the spec, the evidence ledger, output checks, persistence |

- **`work R --host H [--stage S]`** checks ownership and the budget, then claims a pending stage (preferring subagent stages, so workers start first) and returns one line of JSON: the attempt, the `submit` command, other ready and running stages, and the spec with its evidence ledger. A failed stage is claimed only when named. When nothing is claimed, `status` says why: `running`, `held`, `waiting`, `blocked`, `decision`, `done`, `preparing`, `finished`, `abandoned` or `interrupted`.
- **`submit R S --attempt A`** checks ownership and the attempt, then the output (and for the report, the review checks), and completes the stage only under attempt A. A failed check leaves it running. Then it claims the next stage unless `--no-claim`. A repeated submit is answered as a repeat, with the same claim, so a lost reply leaves no orphaned stage.
- **Attempts.** Each claim records an attempt id. `stage done` and `stage fail` on a stage claimed with `work` must name it with `--attempt`, so a stale worker can't settle the live claim.
