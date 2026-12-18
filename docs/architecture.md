# Architecture and Development

How ReviewKit is put together, and how to work on it.

## What it is

**Instructions plus scripts.** Skills (Markdown) tell an agent how to run each stage; scripts (TypeScript), called through one command, do everything that must be exact: diffs, path classification, the revert check, report validation, cleanup. It is not a service or a bot. It runs your own Claude Code or Codex with your `gh` login, and nothing reaches GitHub without your yes.

| Path | What it is |
| --- | --- |
| `skills/review-{plan,explain,nearby,audit,execute,handoff,report,lite}/` | One stage each. `skills/review-pr/` holds what stages share: `headless.md` (what the launcher's sessions follow), `categories.md` (finding categories and the evidence bar) |
| `skills/review-init/`, `skills/reviewkit/` | Drafts `.reviewkit/` for a repository; the pointer skill for the agent you hand a review to (it only says to run `reviewkit guide agent`) |
| `scripts/review/` | The CLI. `cli.ts` is the table of commands (`reviewkit help [agent\|--all]` lists them; flags are parsed strictly). Each command is a module exporting `main(args)`. `profiles.ts` holds one run profile per purpose and level; every other module asks it instead of checking purpose or level (enforced by `profile-lint.test.ts`) |
| `scripts/tui/` | The TUI, in Ink and React. It changes state only through the CLI's own functions or child processes, and draws all review text through a sanitizer, since agents write that text from untrusted code |
| `scripts/install/`, `install.sh` | The installer (prompts, plan, apply, with a manifest of what it owns) and the one-line entry |
| `bin/reviewkit`, `dist/` | The command, and the committed bundles (`reviewkit.mjs`, a launcher that turns on Node's compile cache and loads the CLI in `reviewkit-core.mjs`, and `reviewkit-tui.mjs` loaded only by `reviewkit ui`), so a review needs no `node_modules` |
| `spec/`, `templates/`, `site/` | The JSON schemas, the PR template, the landing page |
| `.claude-plugin/`, `.codex-plugin/`, `.agents/plugins/` | Plugin manifests (they ship the `reviewkit` skill) |

Modules that decide things are pure, so they're unit-tested directly. Every git and gh call goes through `proc.ts`.

## Review runs

Each review is a **run**, recorded in a database. Its id is `<N>-<seq>` (`42-3`: PR 42, third run); other targets use `<key>-<seq>`. A target is a PR (`pr-<N>`), a commit, a range or uncommitted work; the key names the folder `.review/<key>/` and the ref `refs/review/<key>`. Only one run is active per target, base and head. The launcher (`run drive`) owns a run through a lease and passes its id to its agents as `REVIEWKIT_SESSION`, so a stale worker can't settle a resumed run.

Each run has eight stages (`STAGES` in `runs.ts`), each `pending`, `running`, `done`, `failed` or `skipped`:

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

`stage done` needs the stage's output file. Plan, report and finish can't be skipped. `run start` records up-front skips (profile and settings) as stage rows.

**Work and submit.** A stage's session drives it with two calls. `reviewkit work <run> --host claude|codex` claims a pending stage and returns its spec (`reviewkit stage spec` prints it: workspace paths, model, limits, evidence ledger, skill path, inputs, output contract); `reviewkit submit <run> <stage> --attempt <id>` checks the output and completes the stage under that attempt, so a stale worker can't settle a live claim. Stage order, ownership, the budget checkpoint and persistence are the CLI's; analysis is the agent's.

**Delivered runs.** Closeout is no session's stage: delivery, `run finish`, the TUI's `f` and the sweep close runs out through `finishRun`. On delivery the run is finished at once. Every start and `reviewkit cleanup` sweep unfinished runs: one idle for `retention.unfinishedDays` or whose PR closed is finished if delivered, else abandoned. Pending manual checks, issue drafts and a requested post are later tasks that don't hold a run open.

**Driven runs.** `run drive` runs the revert check itself (a process group with a ceiling), records the hand-off done after the report, and at Standard runs execute: the launcher installs the app worktree (`app-prepare.ts`), execute's session starts and probes the app with no host sandbox, and the launcher then stops its process group and whatever else runs in the worktree (`app-sweep.ts`). Consent per repository lives in `pr-code-consent.ts`. Decisions and what v1 doesn't protect against: `spec/185-driven-pr-code.md`.

**Run profiles.** What a run's purpose (code review or QA) and level decide is one `RunProfile` in `profiles.ts`. Adding a purpose takes: an entry in `BUILT_IN_PURPOSES`, a report view (as `testing-report.ts`), its name in the `purpose` enum of `spec/review.schema.json`, its skill text, and its flag and wizard text. `profile-new-purpose.test.ts` runs an unknown purpose through the unchanged engine.

**The evidence ledger** (`reviewkit evidence add|list|resolve`) records what a stage established (a source excerpt, a command result, a revert-check pass, or `unchecked` work) so later stages cite it instead of redoing it, and the report lists what went unchecked. Plan and explain never see test files or execution results through it, execution results are never reused across runs, and the verifier never sees ledger evidence.

## The database

One per user at `$REVIEWKIT_DATA_DIR/state.db`, else `$XDG_DATA_HOME/reviewkit/state.db`, else `~/.local/share/reviewkit/state.db` (`REVIEWKIT_STATE_DB` overrides it; tests use it). Repositories are keyed by the normalised `origin` URL. It uses Node's built-in `node:sqlite` in WAL mode, upgrades with `PRAGMA user_version`, and is internal: the schema can change between versions, and the public contracts are `review.json` and the stats export. A `log-cache/` folder beside it keeps parsed host logs; deleting it is always safe.

## The review workspace

Each run writes to `.review/pr-<N>/runs/<seq>/` in the reviewed repository (excluded through `.git/info/exclude`). `run start` writes `meta.json`, `intent.md`, `files.md`, `source.diff` (the planner's input), `tests.diff` (the auditor's only), `signals.md`, `callers.md`, `comments.md`, `non-findings.md` and `mechanical.md`. Stages write `plan.md`, `explain.md`, `nearby.md`, `audit.md`, `execute.md` with `probes/`, and `revert-check.md`/`.json` comes from the launcher. The report renderer writes `report.md` and `review.json` from the findings and `report-prose.json`; `checklist.md` is added to by the hand-off and the reviewer. `app.pids` and `app-preparation.json` belong to execute and cleanup. `cleanup --trim <run> --keep-review` keeps `report.md`, `review.json`, `plan.md`, `explain.md` and unfiled drafts.

## Isolation and cleanup

Your checkout is never touched: the PR is fetched into `refs/review/pr-<N>`, source is read with `git show` at the recorded head, and the revert check and app use temporary worktrees. Execute uses a throwaway database and skips the checkout's `.env`. `post` and `issue` print the exact text first and send only with `--confirm <token>` for that text.

Every start and a plain `reviewkit cleanup` settle unfinished runs, then remove closed PRs' folders, refs, local apps and unfinished runs. `cleanup <N>` cleans one PR (`--history` deletes its finished runs); `cleanup --trim <run>` trims one run; `cleanup --purge [--history] [--dry-run]` removes everything ReviewKit created for the repository and the log cache. Finished reviews stay unless retention removes them.

## Development

```bash
pnpm install
pnpm build      # bundles scripts/review/ and scripts/tui/ into dist/
pnpm typecheck
pnpm test       # vitest; about a minute. The cli-*.test.ts files run the built dist/, so build first
```

**Rebuild after changing `scripts/` and commit `dist/` with it:** `reviewkit` runs the bundle, and CI fails when it's stale (`esbuild` is pinned because its output changes between versions). Run from sources with `pnpm exec tsx scripts/review/entry.ts <command>`. Tests live in `tests/unit/{review,tui,install}`, named after the module they cover. `revert-check.test.ts`'s jest, vitest, mocha and JUnit cases need `REVIEWKIT_E2E_INSTALL=1`; `pty.test.ts` needs python3. `docs.test.ts` checks the docs against the code (commands and flags they name, configuration defaults, `project.md` sections, routing thresholds, stage prerequisites, the report header). **Never test against the real home folder or this checkout's `.git`:** set `REVIEWKIT_STATE_DB` to a temp file and use temp repositories. Errors print `reviewkit: <message>`; `REVIEWKIT_DEBUG=1` adds the stack.

**Changing a skill.** Skills are prose; a real review is the test, then `reviewkit check trace <run>` checks the rules visible in the logs: `blind-plan` (nothing reads the PR's tests before `plan.md`), `blind-paraphrase`, `subagents`, `no-polling`, `worker-lifecycle` and `outside-workspace`. A stage's logic lives in its `SKILL.md`; project knowledge goes in `.reviewkit/project.md`, never a skill. Prefer a script check to a prose rule, since agents soften findings late in long sessions. A new `skills/*/SKILL.md` needs no other change (a public entry point also needs `agents/openai.yaml`). The `reviewkit` skill is a pointer: change `agentGuide` in `agent-guide.ts` instead.

**Reporting a miss.** When a bug the review should have caught turns up, record the PR, the bug, which stage should have seen it, and why it didn't. Add a library- or pattern-specific rule only once similar misses recur.

**Releases.** Users install from release tags (the install line checks out the newest `v*` tag, never `main`). Bump the version in `package.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and the Claude marketplace entry, run `pnpm build`, tag the commit `v<version>` and push the tag, then check the update path from a clean `HOME`. A release must still open what older releases left behind (the state database, `.review/` runs, settings).

**House style for docs.** Short sentences, concrete words, tables for reference. One topic per file under `docs/`, linked once from `docs/README.md`. Say each fact once and link it. Describe what is, not how it got here. Fix docs in the same change as the code they describe.

**Not covered yet.** JavaScript and TypeScript only; execute and the adapters have no live measurements ([#79](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094)); `post` and `issue` are tested only against a stand-in `gh`; the installer's prompts only through `--yes` and `--dry-run`; setting up (`reviewkit init`, or the terminal UI's offer) hasn't been run in a real agent session.
