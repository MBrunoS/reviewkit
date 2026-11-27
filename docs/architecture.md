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
| `skills/review/SKILL.md` | Thin coordinator: asks the CLI for ready stages and dispatches their specs |
| `skills/review-pr/SKILL.md` | Compatibility alias; no stage order of its own |
| `skills/review-report/`, `skills/review-finish/` | Report consolidation and reviewer closeout instructions |
| `skills/review-pr/categories.md` | The finding categories, the evidence bar, source links and the comment format: every stage that writes findings reads it |
| `skills/review-pr/finding-examples.md` | A worked Blocker and Should fix, and the caps: only the report and Lite, which write the final findings, read it |
| `skills/review-{plan,explain,nearby,audit,execute,handoff}/` | One stage each |
| `skills/review-init/` | Drafts `.reviewkit/` for a repository; `reviewkit init` starts it, never an agent command |
| `skills/*/agents/openai.yaml` | Makes each skill invocable in Codex |
| `scripts/review/stage-spec.ts` | Stage specs from the run's profile: output contracts and live host model routing; generic workers need no agent definitions |
| `scripts/review/profiles.ts` | One run profile per purpose and level: the stages the run has, each stage's skill, inputs, limits and the instructions that purpose and level add, what its level does (explain layout, Ultra's additions, Lite's coverage, headless sessions, the estimate's baseline), whether it counts as code-review history, and its report profile: which report the run writes (a code review's, `report.ts`, or a QA run's, `testing-report.ts`), its findings sections and caps, the notes its level adds, its verification scope and its length target. Every other module reads it instead of checking the purpose or level ([Run profiles](#run-profiles)) |
| `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` | Host manifests and marketplace catalogs |
| `hooks/` | Quiet SessionStart setup, also used by the review skill |
| `bin/reviewkit` | The command every skill runs. It runs the bundled scripts with plain `node`, from the repository under review |
| `dist/reviewkit.mjs` | The scripts bundled into one file by `pnpm build`. Committed, so running a review needs no `node_modules` |
| `dist/reviewkit-tui.mjs` | The TUI (`reviewkit ui`), bundled apart by `pnpm build` and loaded only when it opens. Committed beside the CLI bundle, so the plugins and the installer ship it with no change |
| `scripts/review/` | The scripts (below) |
| `scripts/tui/` | The TUI: `index.tsx` (entry), `app.tsx` (the screen stack and the sidebar's destinations), `screens/` (Home, history by target, usage: `repoOverview` in `overview.ts`, the start wizard, a target's review: its merged findings, the newest run's report tabs, its runs and their stages, settings), `components/` (the shell every screen draws in: header, sidebar and status bar; the panes, their tabs and badges; the command palette), `theme.ts` (the truecolor and 16-colour palettes, and glyphs), `clipboard.ts` (copying findings: OSC 52, a clipboard program, else a file), `targets.ts` (the open PRs, the branch's commits and the uncommitted work the start wizard lists), `settings-form.ts` (the settings screen's form, turned into the patch `settings set --json` takes), `model.ts` (the view model over `review.json`), `source.ts` (the state database, through the CLI's own functions, and `run cancel|finish` in a child process), `run-commands.tsx` (a review's cancel, finish and resume keys: the y/n, the palette entries, the hand-back line), `history.ts` (how history and progress name a run's level), `progress.ts` (the run progress view model), `start.ts` and `start-preview.ts` (the start wizard), `editor.ts` (opening a finding's line in your editor), `setup.ts` (`reviewkit settings`, and `reviewkit doctor --json` in a child process) and `devtools-stub.ts` (stands in for `react-devtools-core` in the bundle). Ink and React ([tui.md](tui.md)) |
| `scripts/install/` | The installer (below) |
| `install.sh` | Checks prerequisites, installs the installer's dependencies, starts the installer |
| `templates/pull_request_template.md` | The optional PR template ReviewKit ships ([pr-template.md](pr-template.md)). `reviewkit init` drafts a repository's copy from it |
| `.github/pull_request_template.md` | ReviewKit's own PR template: a copy of the shipped one, kept identical by `tests/unit/review/pr-template.test.ts` |

### Skills address the tool, not a path

The coordinator puts its installation's `bin/` on PATH for each CLI call. SessionStart also adds that directory to Claude Code's Bash environment when available. Stage specs give workers the absolute launcher path. The init workflow receives the path directly from the coordinator.

## Scripts

| Command | Script | What it does |
| --- | --- | --- |
| `reviewkit run start [<N> \| --commit <rev> \| --range <base>..<head> \| --uncommitted [--staged] [--intent <line>]] [--lite\|--standard\|--deep\|--ultra] [--qa] [--full] [--join\|--replace\|--replace-run <run>] [--post] [--host claude\|codex] [--session <uuid>] [--exclude <glob>]…` | `run-start.ts` | Starts a review run (with no target: the branch's open PR, else uncommitted work, else the branch's commits since the default branch; a PR with a finished review gets an incremental review unless `--full`): fetches the PR into `refs/review/pr-<N>`, or pins a local commit or range at `refs/review/<target>`, records the run, and writes its inputs into the run's own folder. Settles runs left unfinished ([Delivered runs](#delivered-runs-finish-wait-or-expire)), cleans closed PR workspaces and applies retention. `--post` records that the reviewer asked to post the review, so the delivered run waits for closeout instead of finishing on delivery |
| `reviewkit run cancel\|wait\|resume <run>` | `run-start.ts` | Cancels a run, records a wait, or resumes ownership |
| `reviewkit run finish <run>` | `run-finish.ts` (`finishRun`, which settling a delivered run uses too; it loads no CLI command table, as the TUI's bundle loads it), `finish-refusal.ts` (why it would refuse, read-only, so the TUI can ask) | Finishes a delivered review from the command line when nothing needs the reviewer, so a run whose session stopped after the report ([#153](https://github.com/MBrunoS/reviewkit/issues/153)) isn't left active. Refuses unless the report is done, no stage is running, no headless lease holds it, and there is no pending hand-off, no manual check without a pass or skip, no unfiled issue draft and no headless draft without the reviewer's results. Then, in one write transaction, renders `report --final`, records the usage the host logs show, and begins and completes `finish` (finding statuses, run finished) with the reason it was finished from the command line. It never posts, files issues or trims the workspace |
| `reviewkit work <run> --host claude\|codex [--stage <stage>]` | `work.ts` | Claims a ready stage: checks ownership, applies the budget checkpoint, begins the stage under a new attempt id and returns its stage spec with the evidence ledger. Otherwise says why nothing can begin: running, waiting, blocked, a budget decision, finished or stopped ([Coarse operations](#coarse-operations-work-and-submit)) |
| `reviewkit submit <run> <stage> --attempt <id> [--model <id>] (--host claude\|codex \| --no-claim)` | `work.ts`, `settle.ts` | Checks a claimed stage's output and completes it only under its current attempt, then claims the next stage as `work` does. A failed check leaves the attempt running. Once report or hand-off leaves only closeout, it settles the delivery instead: finished when nothing needs the reviewer, else waiting for them, with what for |
| `reviewkit next <run> [--json]` | `stage.ts` | The stages that can begin now, or `done`. It is also the budget checkpoint: with a token budget, it measures usage and applies the headless policy or asks for an interactive decision |
| `reviewkit stage begin\|done\|fail <run> <stage>`, `stage skip <run> <stage>… --reason <why>` | `stage.ts` | Moves a run through its stages. Refuses a step out of order, or on a finished or replaced run. `done` and `fail` take `--attempt <id>` to act only on that attempt |
| `reviewkit status <N\|run> [--json]` | `stage.ts` | A PR's runs, activity, stages and disposition. Open runs can be active, stale or interrupted |
| `reviewkit finding add <run> --json` | `findings.ts` | Records one finding, or a JSON array of them, from standard input and returns the stored data with each `findingId` |
| `reviewkit finding file <run> <id>… [--reason <text>]`, `finding dismiss <run> <id>… --kind contradicted\|decided\|not-worth-it [--reason <text>]`, `finding status <run\|pr\|target> [--json]` | `findings.ts`, `lifecycle.ts` | Records the reviewer's decision on findings, and shows each finding's status: a run's, or a PR's or target's merged across its runs, resolved ones included ([finding-lifecycle.md](finding-lifecycle.md#one-review-per-target)) |
| `reviewkit revert-check <run>` | `revert-check.ts` | The revert check (`revert-check.md`). `revert-job.ts` decides when `work` returns its command, and keeps one check per workspace |
| `reviewkit report <run> [--final\|--show]` | `report.ts` | Renders the Markdown and versioned JSON from the run's findings. `--show` reads the finished report from the database |
| `reviewkit report <run\|pr> --html [--open] [--out <file>]` | `review-page.ts`, `page.ts` | Writes one review as a self-contained HTML page from `review.json` and the run's metadata ([the-report.md](the-report.md#the-review-as-a-web-page)) |
| `reviewkit status --html [--open] [--out <file>] [--all-repos] [--since <date>] [--pr <N>]` | `stats.ts`, `analytics.ts`, `stats-export.ts`, `page.ts` | Writes one self-contained HTML page of review analytics to the data folder, and with `--open` opens it ([analytics-page.md](analytics-page.md)) |
| `reviewkit check review <run\|file>` | `check-review.ts` | Validates the review spec and checks the rendered pair for a run |
| `reviewkit check report <run> [--final\|--trivial]` | `check-report.ts` | Validates `report.md` (`the-report.md`, "How the report is checked") |
| `reviewkit settings` | `settings.ts` | Prints which optional stages run here |
| `reviewkit check config [--json] [--config <file>] [--notes <file>]` | `check-config.ts` | Validates a project config and its notes, the repository's or drafts ([configuration.md](configuration.md#reviewkit-check-config)) |
| `reviewkit status <run\|N> --verbose [--line\|--json] [--record]` | `stage.ts`, `usage.ts`, `logs.ts`, `attribution.ts`, `usage-format.ts` | The run's stages, then live or saved token counts. `--json` and `--line` print only the counts. `--record` saves the breakdown and attribution gaps |
| `reviewkit check trace <run> [--json]` | `trace-check.ts` | Checks a run's session logs against the review's rules: blind plan, subagents, no polling, workers outside the lifecycle, headless writes outside the workspace ([development.md](development.md), "Checking a review's logs") |
| `reviewkit compare <run> <run> [--rates <file>] [--json]` | `compare.ts` | Reads two completed reviews and their measurements from the database |
| `reviewkit compare --pairs [--all-repos] [--json]` | `compare.ts`, `pairs.ts`, `stats-export.ts` | Pairs measured runs of the same head reviewed more than once, says per stage what one run spent and found that the other didn't, and adds the pairs up by what they vary ([review-comparison.md](review-comparison.md#pairs-of-runs-of-one-head)) |
| `reviewkit status [--verbose\|--json\|--csv runs\|stages\|findings] [--since <date>] [--pr <N>] [--all-repos]` | `stats.ts`, `stats-export.ts`, `lifecycle.ts`, `stage-yield.ts` | Summarizes finished reviews, or exports them as versioned JSON or CSV ([stats-export.md](stats-export.md)). Includes filed, dismissed (by kind) and resolved counts per rule and per model ([finding-lifecycle.md](finding-lifecycle.md)), accepted findings per 1k input tokens by level and stage ([review-comparison.md](review-comparison.md)), suggested non-findings entries ([finding-lifecycle.md](finding-lifecycle.md#suggested-non-findings)), and routing shares and Lite misses (`lite-misses.ts`, [review-comparison.md](review-comparison.md#lite-misses)) |
| `reviewkit evidence add <run> --json`, `evidence list <run> --stage <stage> [--environment <text>] [--json]`, `evidence resolve <run> <id> --stage <stage> --by <id> [--environment <text>]` | `evidence.ts` | Records what a running stage established, one item or a JSON array of them (revert-check passes from the check's own report), lists what a stage may reuse, revalidated and filtered by its reading restrictions, and closes unchecked work with newer, valid evidence (`budgets.md`) |
| `reviewkit budget <run> [--json]`, `budget <run> --continue <tokens>\|--finish` | `budget.ts` | Shows a run's soft token budget, raises it, or stops optional work (`budgets.md`) |
| `reviewkit cleanup [<N>…] [--all] [--dry-run]` | `cleanup.ts` | Removes PR workspaces, refs, local apps and unfinished runs |
| `reviewkit cleanup <N> --history`, `cleanup --retention [--dry-run]` | `cleanup.ts` | Deletes finished reviews by PR or retention policy |
| `reviewkit cleanup --trim <run> [--keep-review\|--keep-audit [--keep-execute]]` | `cleanup.ts` | Trims one run's folder |
| `reviewkit status [<N>\|<run>] [--json]` | `stage.ts` | With no argument, lists finished reviews kept for this repository; with one, that PR's runs and their stages |
| `reviewkit cleanup --purge [--history] [--dry-run]` | `purge.ts` | Removes what ReviewKit created for this repository: local apps, workspaces, refs and unfinished runs. Finished runs stay as history unless `--history` is given. Other repositories' records stay |
| `reviewkit root` | `cli.ts` | Prints where ReviewKit is installed |
| `reviewkit review <N> --headless [--host claude\|codex] [--lite\|--standard\|--deep\|--ultra] [--full] [--head <sha> \| --resume <run>] [--json]`, `watch [--label <name>] [--author <login>] [--host claude\|codex] [--lite\|--standard\|--deep\|--ultra] [--full]` | `headless.ts` | Reviews a PR without a session and saves an advisory draft; `watch` queues and reviews new heads of open PRs that match a label or author ([getting-started.md](getting-started.md#run-an-advisory-review-without-an-interactive-session)) |
| `reviewkit headless-guard` | `bash-guard.ts` | Headless Claude's `PreToolUse` hook: refuses a Bash call that could write a file or run a second command |
| `reviewkit ui [<run\|pr>]` | `scripts/tui/` | The terminal UI, bundled apart ([tui.md](tui.md)). Plain `reviewkit` in a terminal opens it too |
| `reviewkit init [--update] [--host claude\|codex]` | `init.ts` | The one way to set a repository up: says why setup needs an agent, then starts Claude Code or Codex in the repository, told to follow the review-init skill by its path, or copies that prompt to run yourself, and ends by pointing to `reviewkit` ([configuration.md](configuration.md#reviewkit-init)). Refuses without a terminal, so an agent's shell never starts a second agent |
| `reviewkit doctor [--json]` | `doctor.ts` | Is this machine and repository ready for a review, and what to fix |
| `reviewkit render <review.json> [--out <file>]`, `closeout <run\|review.json>` | `delivery.ts` | Renders a complete `review.json` without the database, and prints the fixed verdict, asks and report location ([review-spec.md](review-spec.md)) |
| `reviewkit export <run\|review.json> --sarif\|--github-check\|--inline-review [--out <file>] [--publish]` | `adapters.ts` | SARIF, a neutral check or a pending inline review from the same validated review |
| `reviewkit prepare <run> [--install]` | `prepare.ts` | Prepares a pinned manual-testing worktree, and with `--install` its dependencies, without starting the app ([running-the-app.md](running-the-app.md)) |
| `reviewkit stage spec <run> <stage> --host claude\|codex [--json]` | `stage-spec.ts` | A stage's spec: what to read and write, and with which model |
| `reviewkit finding update <run> <id> --json`, `finding remove <run> <id>` | `findings.ts` | Revises or removes one finding |
| `reviewkit finding resolved <run> [--json]` | `findings.ts`, `lifecycle.ts` | The earlier findings of the PR that the run no longer raises, as the `## Resolved since run …` section `--post` appends to the PR comment, or nothing when there are none. Before finish, what finishing will record ([finding-lifecycle.md](finding-lifecycle.md#one-review-per-target)) |
| `reviewkit revert-check [--base <rev>] [--head <rev>] [--mutation] [--keep] [--database-url <url>]` | `revert-check.ts`, `mutation-check.ts` | The revert check between two commits, outside a run. `--mutation` adds the diff-scoped mutation check |
| `reviewkit settings init`, `settings set --json` | `settings.ts` | Creates personal settings if absent; applies a settings patch from standard input ([configuration.md](configuration.md#your-settings)) |
| `reviewkit help [agent \| --all] [<command>]` | `cli.ts` | Lists the commands a person types; `agent` lists the plumbing instead, `--all` both. With a command, its options |

`reviewkit help` lists only the commands a person types. The rest are plumbing: the review skills' lifecycle API, the headless hook and the delivery commands, listed by `reviewkit help agent`. `COMMAND_REGISTRY` in `cli.ts` gives every command, group subcommand (`run start`) and form of a command that takes a verb or a mode (`finding file`, `report --show`, `status --record`) exactly one audience, `user` or `agent`, so a person and the skills can share a command. A unit test checks that each is in exactly one list. `run start --help` groups its flags by concept: target, level, purpose and reviewing again. Session-log attribution (`attribution.ts`) recognizes both spellings of `check report`.

Library modules, without a command:
- `paths.ts` classifies a path into its kind.
- `signals.ts` pulls facts out of a diff.
- `routing-signals.ts` counts the change regions and non-trivial lines routing decides on, and `mechanical.ts` finds the mechanical renames it counts once.
- `path-rules.ts` reads the path sections of `project.md` (Risk paths, Shared paths, Not shared); `shared-paths.ts` and `workspaces.ts` find shared code and workspace units; `scope.ts` checks a PR's expected paths.
- `review-rules.ts` picks the review rules that apply to a change; `settled.ts` builds and checks what a review doesn't raise again (`comments.md`, `non-findings.md`).
- `context-limits.ts` caps the context payloads and ranks callers; `estimate.ts` estimates a review's tokens from past runs; `rates.ts` reads a rates file.
- `overview.ts` counts one repository's reviews for the TUI's status screen (#154): tokens of finished runs by level and stage, runs by outcome, and what became of findings. It reads only the state database, from the sources `status --verbose` uses: saved usage records, run states (`runOutcome`) and finding tracks (`findingTracks`).
- `runners.ts` holds the test runner adapters, and `revert-verdicts.ts` the revert check's verdicts.
- `target.ts` names a run's target (a PR, commit, range or uncommitted work) and its key; `fingerprint.ts` gives a finding one identity across runs.
- `reading-guide.ts` builds the reading guide, `manual-checklist.ts` the manual testing checklist, `fast-approval.ts` Lite's fast-approval checks, and `verification.ts` decides which models may verify a finding.
- `review-content.ts` assembles the complete review content that `review.json` carries; `testing.ts` holds QA mode's names, texts and what `run start --qa` accepts; `ultra-lenses.ts` holds Ultra's lenses.
- `settle.ts` settles delivered runs that never finished (#153): on delivery (`settleDelivery`, from `submit`) and in a sweep (`sweepRuns`) at every start, a plain `cleanup` and, read-only, in `doctor`. See [Delivered runs](#delivered-runs-finish-wait-or-expire).
- Helpers: `args.ts` (what a command's `main` receives), `tool-root.ts` (where the installation is, apart from `cli.ts` so a module the TUI's bundle loads needn't load the command table, which loads the TUI), `repo.ts` (where the database lives, and which repository a checkout belongs to), `run-context.ts` (the repository root, `tryRepoRoot` outside one, and opening a run), `json.ts`, `markdown.ts`, `spawn.ts` (stdio for children that read no input), `stage-outputs.ts` (what plan and audit produced, recorded when each is done, for stage yield, #149), `skip-reasons.ts` (the reasons a stage is skipped with, and `skipKind`, which stage yield counts them by, #149), `package-manager.ts` (the package manager and locked install that the revert check and `prepare` both use, #148: [revert-check.md](revert-check.md)), `process-group.ts` (child processes each in its own process group, so stopping one stops what it runs, and without a session's variables: the TUI's doctor, start preview, measurement and run commands; it lives here, not in `scripts/tui/`, so CLI code can import it without Ink, and `mutation-check.ts`'s `timedRunner` follows it), `proc.ts` (every git and gh call, #148: `git`, `gitOk`, `gh` with `GH_PROMPT_DISABLED=1` and a timeout, `runner` for run start's and the preview's planner, `runAsync` for the TUI's lists; one error shape, `git <args> failed: <first stderr line>`).
- `config.ts` reads `.reviewkit/config.json`.
- `page.ts` is the shell both HTML pages share (`selfContainedPage`, `escapeHtml`), where a run's review page goes (`reviewPagePath`), and writing and opening a page (`writePage`, `openFile`), so the review page needs nothing of the analytics command.
- What a review cost is read from the agents' session logs: `logs.ts` finds, reads and parses them (`Tokens`, `LogEvent`, `LogStream`), `attribution.ts` decides which calls belong to a review and to which stage (`reviewSlices`, `summarize`, `guardianOwner`), `usage-format.ts` writes the counts in words, and `usage.ts` collects and records them for `status --verbose`. `trace-check.ts` and the TUI read the first three, never the command.
- `runs.ts` is the run model: the stages, what each needs first, which steps are allowed, and which stages a run skips from the start given the stages its profile has. Pure.
- The records, in SQLite (below), are four modules: `db.ts` opens the database, with its schema and migrations, and holds the helpers every query uses (`transaction`, `allRows`, `addAll`); `run-records.ts` is the `Run` record and its stored settings, the getters, finished review records and file hashes; `run-lifecycle.ts` holds every transition of a run and of its stages (start, the headless lease, abandon, interrupt, waits, cancel, resume, stage steps, the PR cleanup claim), each refusing with `Refused`; and `history.ts` records and reads what finished runs leave: usage, estimates, `finishedRuns`, `runFilterSql`, retention and purge.
- `run start` (`run-start.ts`) is split by what it does (#122): `start-target.ts` resolves the target and reads what the PR says, `start-diff.ts` captures the diffs and picks the review an incremental run builds on, `start-routing.ts` turns them into a level (`depth.ts`) and the stages skipped from the start, and `start-workspace.ts` renders the files the stages read. `start-plan.ts` (`planReview`) runs the first three in order, up to the estimate, with what touches the outside injected: the git and gh runner, how uncommitted work is snapshotted, how a PR's head and base are found (fetched, or as the clone has them), the state database and the housekeeping hook. `run-start.ts` plans, then records the run and writes its workspace; the start wizard's preview (`scripts/tui/start-preview.ts`) calls the same `planReview` without any of run start's writes, so the two can't drift.

The modules that decide things are pure (data in, data out), so they're unit-tested directly.

### How a command runs

- `bin/reviewkit` only finds the clone and runs `node dist/reviewkit.mjs "$@"`. Every command, `help`, `root` and `stage` included, lives in Node.
- `dist/reviewkit.mjs` is `scripts/review/cli.ts` bundled with esbuild, and only Node's built-in modules stay outside it. It's committed, so the clone needs no `node_modules` or `tsx` to run a review. Only the installer still does.
- **The TUI is a second bundle.** `scripts/build.mjs` builds `scripts/tui/index.tsx` into `dist/reviewkit-tui.mjs`, with Ink, React and Yoga inside it, and turns `cli.ts`'s `import('../tui/index')` into `import('./reviewkit-tui.mjs')`. Only `reviewkit ui`, or plain `reviewkit` when stdin and stdout are terminals inside a repository (and `TERM` isn't `dumb` and `CI` is unset), imports it, so other commands parse none of it: bundled into one file it made every command about 20 ms slower (#124). The TUI build aliases `react-devtools-core` to a stub (an external import would break the bundle), adds a `createRequire` banner (`signal-exit` calls `require`), and sets `NODE_ENV=production` (React's development build adds 0.8 MB). `tests/unit/tui/bundle.test.ts` checks that the CLI bundle holds none of it and still runs without it. The start wizard's preview runs this bundle again in a child process (`previewChild`, exported from `index.tsx`), with optional git locks off and new git objects going to a temporary directory, so working out the route and estimates writes no ref, row, workspace or new object, and never blocks the keys. Like the doctor (`setup.ts`), the child leads its own process group (`scripts/review/process-group.ts`): leaving the wizard kills the group, so a slow `gh` or `git` it waits on doesn't keep running; it runs `reviewkit run start` itself through `dist/reviewkit.mjs`, with an argument list, no shell, and no session variables (`REVIEWKIT_SESSION`, the headless launcher's).
- **The TUI changes state only through the CLI's functions.** `f` and `d` call `decideFindings` in `findings.ts`, the code `finding file|dismiss` runs, on the run `targetFindings` names for the finding (`decideOn`); `x` and `F` run `reviewkit run cancel|finish` in a child process, after asking; resuming is the review skill's, so `R` only copies the line to give the agent. The actions it offers must be `user` commands in `COMMAND_REGISTRY` (a test checks). It reads the review the database keeps for a finished run, never `report.md`. Everything the screens draw from that source, and every message, passes once through `sanitize` (`safeSource` in `source.ts`), which removes escape sequences, control characters and invisible format characters: review text is written by agents from the code under review, and must not colour, link, clear or write to the clipboard of the reader's terminal. For the same reason `e` passes the editor only a positive whole line number (vi runs `+<text>` as an Ex command), opens only files inside the repository, and a workspace `review.json` is read only once it passes the review schema. Ink ignores `NO_COLOR`, so `cli.ts` sets `FORCE_COLOR=0` before importing the TUI, and the selected row has a glyph as well as a colour. Fixed rows keep `flexShrink={0}`, or Yoga squashes them in narrow terminals.
- **One table of commands.** `COMMANDS` in `cli.ts` holds each command's usage line, summary, audience and options. `reviewkit help` and `COMMAND_REGISTRY` are generated from it. Flags are parsed there with `node:util` `parseArgs`, strictly, so every command refuses an unknown flag the same way, with exit code 2.
- **Each command is a module exporting `main(args)`**, which gets its positionals and flags already parsed. `cli.ts` imports only the command it runs.
- **No `import.meta.url` entry checks.** In one bundle every module has the same `import.meta.url`, so such a check is true for all of them, and `cleanup`'s command would run inside `run start`.
- Bundled, a command starts in about 40 ms, against about 130 ms through `tsx` (`reviewkit settings`, measured 2026-11-10).

## Review runs

Each review of a PR is a **run**, recorded in a database rather than inferred from which files exist. Its id is `<N>-<seq>`, such as `42-3`: PR 42, its third run. The PR stays readable in the agents' logs, which `reviewkit status --verbose` matches on.

- **A run belongs to a target** (`target.ts`): a PR (`pr-<N>`), a commit (`commit-<sha12>`), a range (`range-<base12>-<head12>`) or uncommitted work. The key names the target's folder `.review/<key>/` and its ref `refs/review/<key>`. PR runs keep their `<N>-<seq>` IDs; other runs are `<key>-<seq>`. In the database a target other than a PR has a negative number from the `targets` table in the `pr` column, and `runs.target` holds its key, so sequences, the active-run index and cleanup claims work per target unchanged. Only PRs close: cleanup removes another target's folder only when named, with `--all`, or by retention.
- **A run is keyed by PR, base and head.** `run start` prepares inputs in a private directory and commits a run ID, then installs the workspace outside the database write transaction. An installer that stops leaves its ID reserved. Workspace setup holds a two-minute reservation for the comparison, or for the entire head during a headless launch. A process check can reclaim it earlier when both launchers share a PID namespace. PR-wide cleanup waits for live reservations because it removes the shared PR workspace and Git ref. A replacement takes effect after its workspace installs successfully.
- **One active run per PR, base and head.** The check and insert share a write lock and a unique index. `--replace` selects that exact comparison tuple. For an unowned run, use it after confirming the previous worker has stopped. `--replace-run R` explicitly selects a run of the PR across comparison bases. An active managed run can be replaced by its own coordinator. A reviewer can use `reviewkit run cancel R` to abandon a specific run while retaining its workspace, findings, evidence and usage, then name it in `--replace-run R`. A competing active run at the new base and head blocks the replacement.
- **Interactive ownership and waiting.** The plugin creates a UUID per coordinating session, scopes run and stage lifecycle commands with `REVIEWKIT_SESSION`, and records waits for confirmation or reviewer input. Manual CLI starts can opt in with `--session`. A coordinator can claim an unowned active run by marking it waiting if it has no running stages. A new session uses `run resume R --recover <previous-session>` after confirming the previous coordinator and workers stopped. The previous session id is checked inside the write transaction and only running stages move to failed with an interruption reason. Interactive silence alone does not change the run. `run finish R` is the one user command that closes an owned run without `--recover`: its checks (report done, nothing running, no pending hand-off, no manual check without a pass or skip, no unfiled issue draft) and the takeover share the write transaction that finishes the run, so a live session either already has `finish` running, and the command refuses, or hears on its next step that the run is finished.
- **Headless ownership.** A launcher renews a lease bound to its attempt UUID. Expiration means the claim was lost. SIGINT and SIGTERM interrupt an unfinished launcher run and preserve its stages for resumption. After confirming the previous worker stopped, `reviewkit review N --headless --resume R` claims the pinned run with a fresh attempt UUID and keeps its completed stages. A validated draft releases the lease and waits for human closeout. `status` and `next` expose waiting, draft and interruption separately from current stage state.
- **Stages.** Each run has the ten stages plan, explain, second-explain, audit, execute, nearby, lenses, report, handoff and finish (`STAGES` in `runs.ts`), each `pending`, `running`, `done`, `failed` or `skipped`. Second-explain and lenses are opt-in Ultra additions: they stay skipped unless an Ultra run turns them on. `PREREQUISITES` in `runs.ts` holds what each needs first (`tests/unit/review/docs.test.ts` keeps this table equal to it):

  | Stage | Needs done or skipped first |
  | --- | --- |
  | plan | nothing |
  | explain | nothing: a background explainer starts beside the plan |
  | second-explain | explain |
  | audit | plan: it is written before anyone reads the PR's tests |
  | execute | plan, audit: a run without an audit (QA) executes from the plan |
  | nearby | explain, audit, execute |
  | lenses | explain, audit |
  | report | plan, explain, second-explain, audit, execute, nearby, lenses |
  | handoff | report |
  | finish | report, handoff |

  `stage done` needs the stage's file (`plan.md`, `audit.md`…) in the run's folder, and records its hash. Each `begin` binds a new attempt id to the stage, kept with it in the database. Plan, report and finish can't be skipped. `run start` skips, with their reasons, the stages the run's profile doesn't have and those the reviewer's settings turn off (`plannedSkips`). The skips are stored as stage rows, so a run started by an older version keeps the skips it started with. Marking `finish` done finishes the run: it's frozen from then on, and a later incremental run builds on it.
- **Stale.** `status` calls an active run stale once a newer run of the PR exists. Finishing it still records the review of its own head, never of the newer one.

### Delivered runs: finish, wait or expire

Closeout (`finish`) waits for the reviewer by design, and `work` never claims it unnamed. People often read the report and walk away, which left the run active for good: shown as running, its clock still counting, and outside the history that `finished` is (incremental baselines, usage samples, finding statuses). `settle.ts` settles such runs (#153).

- **On delivery.** When a `submit` of report or hand-off leaves only closeout (report done, hand-off done or skipped, finish pending, nothing running, an interactive run), the run is settled at once. If nothing needs a person (`finishBlocker` in `finish-refusal.ts`: no pending hand-off, no manual check without a pass or skip, no unfiled issue draft) and the run wasn't started with `--post`, it is finished through `run finish`'s path (`finishRun`): the final report, the usage the host logs show, the finding statuses, `finish` done with the reason "finished on delivery: nothing needed the reviewer". The reply is `status: finished` with `finishedOnDelivery`. Otherwise the run waits for the reviewer (`waiting_for = 'reviewer'`) with what for in `waiting_reason` ("hand-off pending", "2 issue drafts", "post requested") and since when in `waiting_since` (schema 23), and the reply is `status: waiting` with `waitingReason`. The session keeps ownership, so it resumes with `run resume` and claims finish by name. `stage done` stays a single step and settles nothing: the sweep catches a run delivered that way.
- **The sweep.** Every interactive and headless start (`onTarget`), and a plain `reviewkit cleanup`, runs `sweepRuns` over the repository's active runs, a headless launcher's claim excepted. A sweep leaves a run alone while a session may still be at it: for an hour after anything last happened to it (`IDLE_GRACE_MS`), twelve hours when a session owns it and isn't waiting on the reviewer (`OWNED_GRACE_MS`). Past that, a run delivered and left idle is settled as above (one whose finish the final render refused keeps waiting for the agent, and isn't retried each sweep). A run is stale once it has waited (`waiting_since`) or sat idle (its newest stage step) for `retention.unfinishedDays` (7 by default), or, when the open PRs were listed (at most every six hours at start, always in `cleanup`), once its PR closed or moved to a new head, past the grace period and while nothing of the run runs. A run that can't be settled is reported in one line, and the sweep goes on with the next. A stale delivered interactive review is finished: with "nothing needed the reviewer", or with what it left undone (`finishRun`'s `limits`: running stages failed, a hand-off not done skipped, a pending hand-off line rewritten to say it wasn't done; manual checks without a result and unfiled drafts stay as the report lists them). Anything else stale (an estimate never confirmed, a review that never reached its report, a headless draft nobody finished, a delivered review whose final report won't render) is abandoned with the disposition `stale`. Every settlement prints one line (`run 42-1: finished: …`); `cleanup --dry-run` and `doctor` list them without changing anything.
- **Readers.** `status` shows `waiting for reviewer (2 issue drafts)`; the TUI shows a delivered run as waiting for you, never as running: Home offers to finish it, the run lists say "waiting for you", and its elapsed time stops at the report (plus closeout's own time, once it ran). A `stale` run reads as expired.

### Run profiles

What a run's purpose (code review or QA) and level (Lite, Standard, Deep, Ultra, legacy Quick) decide is one `RunProfile` in `profiles.ts` (#122), resolved from the purpose and level the run recorded every time it's read. Nothing new is stored, so old runs load as before. A run at a level no version knows gets its purpose's unlevelled profile, which does nothing a level does, and a purpose it doesn't know is read as a code review.

Each purpose is one entry in `BUILT_IN_PURPOSES` (a `PurposeDefinition`): its label, whether it records code findings and counts as review history, the levels `run start` starts it at, its stages when they aren't the level's, its inputs and instruction, and its report. The entry's name is what its runs record as `RunConfig.purpose` and review.json's `purpose`; the code review (`DEFAULT_PURPOSE`) records none. The TypeScript types of those fields (`RecordedPurpose`) come from the same table.

- **`stages`**: the stages the run has. `plannedSkips` in `runs.ts` skips the others at start with the profile's `absentReason`, and, when `followsStageSettings`, the stages the settings turn off, with the settings' reason first. A QA run has plan, execute, report, hand-off and finish; Lite has its one pass (report) and finish.
- **`history.countsAsReview`**: whether the run is code-review history: incremental bases, reviewed heads, finding lifecycle, Lite escalation, estimate samples, retention and stage yield. Queries read it through `reviewHistorySql()`, a SQL predicate built from the same table (it names the purposes that aren't review history, so a run that records no purpose, or one this version doesn't know, counts), and runs already read through `countsAsReview(run)`.
- **`label`** and **`codeFindings`**: what run lists show after the level (`standard QA`), and whether the run has findings to count.
- **Level traits** (`levelTraits(level)` for a level alone): the explain layout, the explainer model and effort, Ultra's opt-in additions and its confirmation, Lite's coverage and no revert check, headless sessions per stage, the estimate's typical input, and what the start wizard says about the level.
- **Stage specs** read its skills, inputs, limits and instructions; **the report** reads its `report` profile (`ReportProfile`), whose `ReportView` also says how the web page and the TUI lay the review out (`layout`, `pageLayout`, `outcome`).

Only `profiles.ts` and `run start` check the purpose or compare the level to a literal. Run start is `run-start.ts` and `start-*.ts`, which turn flags into a profile, and the TUI's start wizard (`scripts/tui/start.ts`, `start-preview.ts`), which turns a person's choices into the same flags. `tests/unit/review/profile-lint.test.ts` parses every other module under `scripts/review/` and `scripts/tui/` with the TypeScript compiler. It fails on any read of a purpose (a name holding one may be handed on, but not compared or tested for truth); a level compared with anything but another level (constants followed to their values), ordered against a string, tested by a regular expression, or compared through what a call made of it (`levelName(run.level) === 'Deep'`); a level or purpose name compared, switched on, found in a list (by membership or by a callback), picked from one or used as a map key; a level taken apart (`level.startsWith`, `level.length`); a value indexed by the level; a level handed to one of run start's own helpers, or to any helper together with a level's name; SQL that selects by level or purpose; a retired helper (`isTestingRun`, `deepWorkflow`…); or a `testing` flag. Its exceptions (the level definitions, CLI flag parsing, stored settings keyed by level, stats counted per level, the wizard screen's choice) are listed in the test by file and exact code, each with why.

**Adding a purpose** (a security-only review, say) means adding a profile, plus its report, its data contract and its skill text, with no edit to the stage engine (`runs.ts`, `run-lifecycle.ts`, `stage.ts`, `work.ts`, `stage-spec.ts`) or the history queries:

1. **The profile:** one entry in `BUILT_IN_PURPOSES` in `profiles.ts`, named as its runs will record it: its label, `codeFindings`, `history.countsAsReview`, `startsAt`, its `plan` of stages (or none, to follow the level's), the `inputs` and `instruction` its stages get, and its `view`. `RecordedPurpose`, and with it `RunConfig.purpose` and review.json's `purpose` type, follow.
2. **The report:** a `ReportView` (as `testing-report.ts` is QA's): how it renders, checks, closes out and exports, its page labels, `layout`, `pageLayout`, and `outcome` when it has no findings verdict.
3. **The data contract:** its name in the `purpose` enum of `spec/review.schema.json`, and any review.json fields of its own there (a new `specVersion` if so). Nothing in the database changes.
4. **The skill text:** what its stages do differently, under `skills/` (the instruction tells each stage its purpose), and the review skill's request table for how a person asks for one.
5. **Starting one:** its flag in `cli.ts` (the profile's `flag` names it), and in `run-start.ts` the purpose chosen from it and its option checks; its levels and the level it starts at without a flag are the profile's `startsAt` and `defaultLevel`. In the start wizard's model (`scripts/tui/start.ts`), its option text (`PURPOSE_DETAILS`) and whatever rules it out (`purposeProblem`); the wizard's screen offers what the model lists, with no edit.

`tests/unit/review/profile-new-purpose.test.ts` registers a purpose no module knows (`registerPurpose`, the same table) and runs it through the unchanged engine, stage specs and history queries from its profile alone.

### The database

- **Where:** one database per user, in the data folder: `$REVIEWKIT_DATA_DIR/state.db`, else `$XDG_DATA_HOME/reviewkit/state.db`, else `~/.local/share/reviewkit/state.db`. It is data, so it stays out of the config folder, which people often sync or commit with their dotfiles. Nothing tracked changes, and deleting a clone keeps its history. `REVIEWKIT_STATE_DB` overrides the whole path, which the tests do.
- **Repositories:** every run belongs to a row in `repos`. Its key is the normalised `origin` URL (no scheme, credentials, port or `.git`, lower-case host), so every checkout and worktree of a repository, over SSH or HTTPS, shares one row. Without a remote the key is the first root commit. Adding or changing `origin` gives the repository a new key, so its earlier runs stay under the old one. Run ids like `42-1` are unique within a repository and looked up within the current one; internally runs have an integer key that the other tables reference.
- **Driver:** Node's built-in `node:sqlite`, which needs no flag from Node 22.13, so ReviewKit needs Node 22.13 or newer. No native build at install. It's still marked experimental, so `bin/reviewkit` hides Node's ExperimentalWarning. `db.ts` loads it with `process.getBuiltinModule` when a database opens: commands that don't use it never load it, and vitest can run it.
- **Concurrency:** WAL mode and a 5-second busy timeout, since a background explainer and the coordinator write at the same time. `transaction()` takes the write lock with `BEGIN IMMEDIATE`; a nested call joins the outer transaction instead of failing, and the outer call commits or rolls back all of it.
- **Tables:** `repos` holds repository keys. `runs` holds revisions, state and the start-time settings snapshot. `stages` holds stage outcomes, timestamps and reported models. `findings`, `review_records` and `artifacts` hold observations, finished review inputs, and file hashes. `usage_collections` holds a versioned breakdown and known gaps for each measured run. `evidence` holds the evidence ledger: source excerpts, command results and unchecked work, per run. `run_budgets` holds a run's revised token budget, its last measured usage and the decision taken when it was spent. `finding_status` holds each finding's lifecycle (new, still there, resolved) and the reviewer's decisions (filed, dismissed with its `dismissal_kind`), per run; `runs.findings_tracked_at` marks runs that recorded them. `usage` holds the full-run samples the whole-review estimate uses; per-stage estimates read `usage_collections`. `run_estimates` holds the estimate `run start` made for each run, so it can be compared with actual usage later. `stage_outputs` holds what plan and audit produced, counted from their outputs when each was done: cases planned, cases mapped to a test, untested high-risk cases and the revert check's tests by verdict (#149). `targets` gives each target other than a PR (a commit, range or uncommitted work) the negative number its runs are keyed by. `run_sequences` holds the last run number per PR or target, so a run's `<N>-<seq>` is never reused, even after its row is deleted. `review_queue` holds the heads `watch` has queued, and a completion receipt per reviewed head that outlives cleanup, so a reviewed head isn't reviewed again. `pr_cleanup` holds the process cleaning up a PR, so cleanup and a new run can't claim it together. Each run records the worktree it started in, since its folder is there.
- **Schema upgrades.** `PRAGMA user_version` identifies the schema. The review history upgrade preserves rows from the per-user schema (version 9) and imports finished review artifacts still on disk. The finding status upgrade (version 14) keeps every finding; runs finished before it have no statuses and read as unknown. The run estimates upgrade (version 15) adds an empty table; runs started before it have no stored estimate. Unsupported schema versions require a compatible ReviewKit version or a new database. Run numbers per PR are never reset, even by `purge --history`, so a worker still unwinding can't reach a new run by its old id.
- **Internal.** The schema can change between versions. Nothing outside ReviewKit should read it: the public contract is `review.json`, the review spec (#1).

### Recording findings

Pass one JSON object, or a JSON array of them, to `reviewkit finding add <run> --json`. An array is recorded in one transaction: an invalid or refused item rejects the whole batch, the message names its position (`item 2 of 3: …`), and the reply is an array in the same order. The run must be active. Use one of the report's four categories and a risk of `H`, `M` or `L`. Use a repository-relative path and a 1-based inclusive line range at the run's reviewed head. Give the source excerpt in `quote`, name the applicable rule and describe the proof or the claim to verify in `evidence`.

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

Sending the same finding again within an active run returns the existing row. On an incremental run, the CLI looks for the same fingerprint (rule, path and whitespace-normalized quote) in the previous finished run, with the matcher in `fingerprint.ts` that `compare` and the finding lifecycle also use. A unique match keeps its ID even if the line numbers or severity change. If several excerpts match, the CLI uses a unique match at the same range. Otherwise it assigns a new ID. A previous ID can be reused only once per run.

Deleting a run from the database also deletes its findings, usage and review record. Workspace cleanup keeps these rows for finished runs so later incremental reviews can match findings.

## The review workspace

Each run writes to its own folder, `.review/pr-<N>/runs/<seq>/`, in the reviewed repository. `.review/` is listed in that repository's `.git/info/exclude`, not its `.gitignore`, so no tracked file changes.

| File | Written by | Read by |
| --- | --- | --- |
| `meta.json` | run start | everything: the run id, base and head commits, the run it builds on, intent boundary, trivial flag, mobile platforms, excluded patterns and files, and the renames routing counted once (`mechanical.ts`), which the report renders |
| `intent.md` | run start | plan, explain: nonce-bound PR title and description (bot summaries and template comments stripped) and linked or referenced issue text |
| `files.md` | run start | plan, explain: changed files by kind, with line counts, and the excluded files |
| `source.diff` | run start | plan, explain: everything except tests, generated and excluded files |
| `tests.diff` | run start | audit only |
| `signals.md`, `callers.md` | run start | plan, explain |
| `mechanical.md` | run start, only when the diff has a rename | explain, audit, report, Lite |
| `comments.md` | run start, PR targets only | report and the verifier only: the PR's review threads and top-level comments without bots, nonce-bound, capped by `commentsChars` |
| `non-findings.md` | run start, from `.reviewkit/org/non-findings.md` | report and the verifier only |
| `plan.md` | plan | audit, nearby, report; the next incremental run |
| `explain.md` | explain | nearby, report, `check report`; the next incremental run |
| `nearby.md`, `issues/*.md` | nearby | report; drafts are offered for filing |
| `revert-check.md`, `.json` | revert check | audit |
| `audit.md` | audit | execute, report |
| `execute.md`, `probes/` | execute | report |
| `checklist.md` | report renderer; hand-off adds preparation, reviewer adds results | Phase B; retained after trim |
| `app-preparation.json` | `prepare` | hand-off and cleanup: run-owned pinned worktree, installation outcome, startup command and limitations |
| `app.pids` | execute, hand-off | cleanup: the local app's processes, stopped by the trim (`running-the-app.md`) |
| `report-prose.json` | coordinator | the report renderer |
| `report.md` | report renderer | you and the next incremental run |
| `review.json` | report renderer | consumers of the [review spec](review-spec.md) |

At the end, `cleanup --trim <run> --keep-review` keeps copies of `report.md`, `review.json`, `plan.md`, `explain.md` and any unfiled issue drafts. An incremental run copies its baseline report and structured review from the database into its own workspace. It also copies the previous plan and explanation when available and reports which inputs are missing. A rerun rebuilds the other inputs.

## Installer

`scripts/install/` has three layers, so the part that decides what to install can be tested without a terminal:

| Layer | File | Does |
| --- | --- | --- |
| Prompts | `main.ts` | Asks the questions, or uses the last answers (`--yes`, or no terminal) |
| Plan | `plan.ts` | Turns answers into skill and command links and a shared settings setup action |
| Apply | `apply.ts` | Writes the plan, and records each file in the manifest |

- **Links.** The manual installer links skills and the command into the clone. No agent files are installed. Old recorded model choices migrate into settings, and unmodified old agent files are removed by the existing manifest reconciliation.
- **Personal settings.** SessionStart and the review skill invoke `reviewkit settings init`. Manual installation calls the same settings implementation and can apply user-selected preferences or migrate legacy models.
- **The manifest.** `install.json` tracks the links owned by Manual installation. A re-run removes what you deselected. `--uninstall` removes its unmodified entries and empty folders it created. Shared settings survive both Manual installation and plugin uninstalls.
- **Only our own files.** A file is replaced or removed only if it's still ours: a link into the clone, or a file whose content matches what we wrote. Anything else is reported and left alone.

Target folders and the variables that redirect them (used by the tests, and for unusual setups):

| Target | Default | Variable |
| --- | --- | --- |
| Claude Code skills and agents | `~/.claude` | `CLAUDE_CONFIG_DIR` |
| Codex agents | `~/.codex` | `CODEX_HOME` |
| Codex skills | `~/.agents/skills` | `REVIEWKIT_AGENTS_SKILLS_DIR` |
| The `reviewkit` command | `~/.local/bin` | `REVIEWKIT_BIN_DIR` |
| Settings and manifest | `~/.config/reviewkit` | `REVIEWKIT_CONFIG_DIR`, or `XDG_CONFIG_HOME` |

**Name clashes.** Prefer a plugin install or a manual installation, so the entry point resolves one installed tool root for all stage skills and CLI calls. Generic workers do not resolve named agents from the project or user config.

## Isolation and safety

- **Your checkout is never touched.** The PR is fetched into `refs/review/pr-<N>`, source is read with `git show` at the run's recorded `head` SHA (the ref can move when another run fetches a newer push), and the revert check works in a temp worktree.
- **Never your dev database or `.env`.** Execute and the hand-off use a throwaway database, and start the app without the checkout's `.env`. `--database-url` refuses non-local hosts and the URL from `.env`.
- **Nothing reaches GitHub without you.** Issue drafts are offered one by one; `--post` shows the report and asks before commenting.
- **No browser.** The agents never drive one.

## Cleanup

- Interactive and headless starts, and a plain `reviewkit cleanup`, first settle runs left unfinished ([Delivered runs](#delivered-runs-finish-wait-or-expire)), so a delivered review of a closed PR is kept as history before its folder goes. A closed PR whose run is still active (in the sweep's grace period) keeps its folder: a later cleanup settles the run first.
- Interactive and headless starts remove closed PRs' folders, refs, local apps and unfinished runs in the current checkout. Listing the open PRs costs a GitHub call, so a start does this at most every six hours per checkout (`.review/.housekeeping` records the last listing that worked); `reviewkit cleanup` does it any time. Every start prunes revert-check worktrees over an hour old.
- `reviewkit cleanup <N>` does the same workspace cleanup for a specific PR. Add `--history` to delete its finished runs recorded in this checkout.
- Finished reviews stay in the per-user database by default. Set `retention.perPr` or `retention.days` to prune them on review start, with the same six-hour spacing. Run `reviewkit cleanup --retention --dry-run` to preview the same policy, or omit `--dry-run` to apply it immediately. Automatic cleanup and retention require a complete list of open PRs from GitHub. Automatic workspace cleanup skips closed PRs with active runs.
- Each PR folder records the state database its runs are in, in `.review/pr-<N>/.state-db`. With `REVIEWKIT_STATE_DB` pointing at another database, that database can't see those runs. So cleanup keeps the folder and its ref, and only `reviewkit cleanup <N>` removes them. `run start` refuses to add a run to such a folder. Folders from before the marker have none and are cleaned up as before.
- Retention protects active runs, the newest finished run of each open PR, and finished runs another run references as its baseline.
- `reviewkit status` lists the finished reviews for the repository. Use `reviewkit report <run> --show` to render one directly from the database.

To remove everything at once, in every worktree of the repository:

```bash
reviewkit cleanup --purge --dry-run   # list only
reviewkit cleanup --purge             # remove files, refs, worktrees and unfinished runs
reviewkit cleanup --purge --history   # also remove this repository's finished runs, with their usage and findings
```

`cleanup --purge` only touches the current repository's records; the database itself is shared and stays. A review running in another session breaks if you purge.


## Plugin dispatch contract

`reviewkit stage spec <run> <stage> --host claude|codex --json` returns version 1: run/base/head, absolute workspace and CLI path, execution mode/model/effort, the stage's investigation limits and the run's token budget (`budget`), the evidence ledger commands (`evidence`), skillPath, inputs and output contract. Output file names are relative to the workspace. Optional inputs can be absent after a stage is skipped. The spec refuses unavailable stages and mismatched run metadata without changing stage state. It reads settings on each request; it does not persist a model in copied agent files.

`next` and `work` use the dependency graph in `runs.ts`, including the explainer prerequisite for nearby. A plugin never has a duplicate graph. The coordinator owns the lifecycle (`work`, `submit`, and `stage begin/done/fail`); workers omit lifecycle commands in the standalone stage skills. It starts eligible generic workers before inline work, waits through runtime completion events, and marks a failed worker failed. All inline stages inherit the session model. A host that cannot honor a requested worker model runs inline and reports that limitation. Before dispatch, the coordinator starts an enabled revert check in a background shell when available. Audit joins that job before consuming its results. A resumed session waits only for workers it can observe and retries a running stage after the reviewer confirms its previous worker stopped.

Report consolidation and finish are separate internal stage skills. v0.7 review.json is the complete delivery source; standalone render and all adapters consume it. Finish relays the fixed CLI closeout rather than rewriting Markdown. The handoff stage asks which checks to prepare and returns a pause after writing its checklist; the coordinator marks handoff done and waits for the reviewer before finish. GitHub mutations remain behind explicit, text-specific confirmation.

Packaging references: [Claude Code plugin reference](https://code.claude.com/docs/en/plugins-reference), [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins). The OpenAI compatibility manifest is deliberate; current hosts continue to support `.codex-plugin/plugin.json`. Hook trust and plugin menus remain host-managed.

For an incremental run the spec points to the copied baseline files. Planning reuses the previous plan when available. Report consolidation reads the previous report and any structured findings after audit. A candidate trivial review keeps the explainer inline until the planner confirms the claim; the planner's spec then permits explicit analysis skips, without adding a branch or stage order to the coordinator.

### Coarse operations: work and submit

The coordinator drives a review with two calls per stage instead of about seven (`next`, `stage spec`, `stage begin`, `evidence list`, then `stage done`, `next`). The older commands remain, for runs in progress and manual use.

| Owner | What it does |
| --- | --- |
| Host agent | Starts each call, dispatches workers, does the analysis, talks to the reviewer, and approves external actions |
| CLI, inside a call | State transitions, ownership and waiting checks, the budget checkpoint, stage order, the spec, the evidence ledger, output and review checks, persistence |

- **`work R --host H [--stage S [--adopt]]`** first checks the run's disposition and ownership, with the same `assertCoordinator` rules as every lifecycle step (#77): another session's run is `blocked`, and a run waiting for the reviewer is `waiting`. It then runs the budget checkpoint, which reads host logs before taking any lock; `decision` means the reviewer must choose. A plain claim takes only **pending** stages other than finish. Finish waits for the reviewer, and a failed stage waits for its blocker, so both are listed in `held` with the reason and begin only when named with `--stage`. Among the claimable stages it prefers one that runs in a subagent, deciding the routing without building every spec, so workers start before inline work. An inline explain comes next, before plan, so its paraphrase is written before the session reads `intent.md` (#86). It builds the chosen stage's spec and evidence ledger before the write lock, because the ledger's validity checks run git. Under the lock it only begins the stage, and that begin checks ownership and readiness again. A concurrent claim that began the stage first sends this one on to the next. A ready stage whose spec can't be built or begun, such as one whose skill is missing, is listed under `unavailable` and the next is tried. The spec carries the ledger in `evidence.current`, with the same full records `evidence list --json` returns. The reply is one line of JSON: `run`, `began`, `attempt`, the `submit` command, the stages still `ready` and `running`, `held`, and the `spec`. When nothing is claimed, `status` is one of: `running` (wait; `held` may list failed stages to report); `held` (nothing runs and every ready stage must be named); `waiting`, `blocked`, `decision`, `done`, `preparing` (`run start` is still setting the run up), `finished`, `abandoned` or `interrupted`, with a `message`. A reply that claims nothing by design (`submit --no-claim`, or a repeated submission) says `available` when a plain `work` would claim a stage.
- **`submit R S --attempt A`** checks ownership, the stage's state and the attempt first, so a stale worker learns it lost the stage before being asked for an output. It then checks the stage's output file and, for report and finish, the review checks that `stage done` applies, and completes the stage only while A is its current attempt. A failed check changes nothing: the stage stays running under A, and the diagnostic says to fix and submit again or `stage fail … --attempt A`. Unless `--no-claim` is given, it then claims the next stage as a plain `work` does, never finish or a failed stage, recording that this submission made the claim. In headless Phase A it claims nothing after the report. Once the stage is done, a failure in the follow-up claim is reported as `blocked`, never as a crash. Submitting a completed attempt again begins nothing new. It returns `repeated: true`, plus the claim the first submission made (`resent: true`, same attempt) while that stage still runs and the caller still owns the run, so a retry after a lost reply leaves no orphaned stage. A coordinator that has lost the run gets `blocked` and no spec or attempt. A submission that is refused because an earlier submission of the same attempt completed the stage meanwhile is answered as a repeat.
- **Attempts.** `stage begin` and `work` record an attempt UUID on the stage, and `stage begin` prints it. A failed or interrupted stage keeps its old attempt until it is claimed again, so a stale worker, an earlier session or a recovered owner's predecessor can't complete or fail the new attempt. A stage can be running with no attempt the coordinator knows: one begun before schema 19, or one whose `work` reply was lost. Once its worker has stopped, `work R --stage S --adopt` lets the current coordinator take it over under a new attempt, and the old one can no longer settle it. Adoption runs the checks of beginning the stage: ownership and the headless lease, the finish guard, and the budget checkpoint. An attempt claimed with `work` or adopted is bound: `stage done` and `stage fail` on that stage must name it with `--attempt`, so a stale worker that never knew it can't settle the live claim. An attempt from `stage begin` isn't bound, so the manual lifecycle still works without one. Output hashes are taken before the done step and recorded inside it, so an output that can't be read refuses the step and leaves the stage running. `run resume --recover` interrupts running stages as before.
- **Measurement.** `reviewkit status <run> --verbose` splits stages at the `"began"` field of a `work` or `submit` reply, and `check trace` reads the subagent routing from the spec in that reply. The host's own context is outside the CLI: these calls remove mechanical round trips, not tokens the host already holds.
