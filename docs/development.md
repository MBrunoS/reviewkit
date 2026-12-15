# Development

How to work on ReviewKit itself.

## Setup and tests

```bash
pnpm install
pnpm test        # vitest: everything under tests/
pnpm typecheck
pnpm build       # bundles scripts/review/ into dist/reviewkit.mjs, and scripts/tui/ into dist/reviewkit-tui.mjs
```

**Rebuild after changing `scripts/review/` or `scripts/tui/`, and commit `dist/` with it.** `reviewkit` runs the bundle, not the sources. CI (`.github/workflows/ci.yml`) fails when the committed bundle is out of date; `esbuild` is pinned because its output changes between versions. To run from the sources: `pnpm exec tsx scripts/review/entry.ts <command> …`.

Tests live in `tests/unit/review/` (the scripts), `tests/unit/tui/` (the TUI) and `tests/unit/install/` (the installer), named after the module they cover. A few are worth knowing:

- **`cli.test.ts`** runs the committed bundle in a temp repository: commands, flag errors, a driven run through its stages, cleanup, and `post` and `issue` through a stand-in `gh`. **Run `pnpm build` before `pnpm test`.**
- **`revert-check.test.ts`** runs the whole check on throwaway repositories. jest, vitest, mocha and JUnit cases need `REVIEWKIT_E2E_INSTALL=1` (they install from npm).
- **`docs.test.ts`** checks the docs against the code: commands and flags, the Scripts table, stage prerequisites, database tables, modules, default settings, `project.md` sections, routing thresholds, the report header.
- **`pty.test.ts`** runs the built TUI in a pseudo-terminal (needs python3; skipped otherwise).
- **`trace-check.test.ts`** runs `check trace` on the logs in `tests/fixtures/traces/`.

`tests/fixtures/review-config.json` uses every config field.

**Never test against the real home folder or this checkout's `.git`.** Set `REVIEWKIT_STATE_DB` to a temp file, use temp repositories, and point installer targets at a temp folder ([Installer](architecture.md#installer)).

**Scripts that need a repository** (`run start`, `revert-check`, `check config`) are checked on a real repository with an open PR, then cleaned up with `reviewkit cleanup <N>`.

**Dev scripts:**
- `pnpm exec tsx scripts/dev/bench-logs.ts --bundle <old dist/reviewkit.mjs> --bundle dist/reviewkit.mjs` benchmarks log reading on synthetic logs. Run it for any change to reading host logs.
- `pnpm exec tsx scripts/dev/replay-routing.ts --repo <checkout> --runs <export.json>` re-routes the runs in a `reviewkit status --json --all-repos` export and compares levels. Run it before shipping a routing change.

**Errors** print `reviewkit: <message>` and exit 1. `REVIEWKIT_DEBUG=1` adds the stack trace.

## Changing a skill

Skills are prose. A real review is the test; afterwards, `reviewkit check trace <run>` checks the rules visible in the logs ([below](#checking-a-reviews-logs)).

- **One source of truth.** A stage's logic lives in its `SKILL.md`; workers are generic. `categories.md` defines the finding categories. `skills/review-pr/output-rules.md` goes into every stage spec.
- **Load references only when needed.** Common work stays in `SKILL.md`; references open only when their condition applies.
- **Prefer a script check to a prose rule.** Agents soften findings late in long sessions. If a rule matters, make a script enforce it, as `check report` does.
- **Keep the plan blind.** Nothing may read the PR's tests before `plan.md` exists.
- **Project knowledge goes in `.reviewkit/project.md`,** never in a skill.
- **A new skill folder** needs no other change: the installer and plugins pick up every `skills/*/SKILL.md`. A public entry point also needs `agents/openai.yaml`.
- **The reviewkit skill is a pointer.** Change `agentGuide` in `scripts/review/agent-guide.ts` (printed by `reviewkit guide agent`), not the skill.

## Checking a review's logs

`reviewkit check trace <run>` reads the run's session logs and checks the tool calls, in order, against these rules (`scripts/review/trace-check.ts`):

| Rule | Fails when |
| --- | --- |
| `blind-plan` | An agent reads `tests.diff` or a test file before `plan.md` is written |
| `blind-paraphrase` | `intent.md` is read before `explain.md` has its `## What the diff does` section |
| `subagents` | The spec said `subagent` for explain or nearby, but the coordinator did the work, or read the output before the subagent finished |
| `no-polling` | The coordinator runs `sleep` or `watch`, or repeats a call three times in a row |
| `worker-lifecycle` | A subagent runs `reviewkit stage begin`, `done` or `fail`, `work` or `submit` |
| `outside-workspace` | A driven run writes outside its workspace |

It exits 1 on violations; `--json` adds call counts. Run it after any review that changed a skill, or went wrong.

It can't see paths built at run time (variables, globs, scripts the agent wrote), calls the host doesn't log, or whether the plan or findings are any good.

## Reporting a miss

When a bug the review should have caught turns up, record the PR, the bug, which stage should have seen it, and why it didn't. Misses tune the planner and explainer. Add a library- or pattern-specific rule only once similar misses recur.

## House style for these docs

- **Short and plain.** Short sentences, concrete words. Tables for reference, bullets for lists, paths in backticks.
- **One topic per file,** kebab-case, flat under `docs/`, linked once from `docs/README.md`. Open with one H1 and at most a sentence on what the page covers.
- **Say each fact once.** Other docs link to it. Link source files instead of copying lists from them.
- **Describe what is, not how it got here.** No decision dates, issue numbers as provenance, or "it used to" notes. Link an issue only to show where unfinished work is tracked.
- **Fix docs in the same change** as the code, skill or installer they describe.

## Not covered yet

- **JavaScript and TypeScript only.** The revert check runs vitest, jest, node:test, mocha, bun test and JUnit commands; other languages' tests are listed as not revert-checked.
- **Live measurements** of execute and the adapters are tracked in [this #79 comment](https://github.com/MBrunoS/reviewkit/issues/79#issuecomment-6981882094).
- **`reviewkit post` and `reviewkit issue`** are tested only against a stand-in `gh`.
- **The installer's prompts** are tested only through `--yes` and `--dry-run`.
- **`reviewkit init`** hasn't yet started the review-init skill in a real agent session.

## Releases

Users install and update from release tags: the install line checks out the newest `v*` tag (`git tag --sort=-v:refname`), never `main`. To release:

1. Bump the version in `package.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json` and the Claude marketplace entry, and rebuild the bundle (`pnpm build`); CI checks `dist/` is current.
2. Commit, then tag that commit `v<version>` and push the tag: `git tag v0.3.0 && git push origin v0.3.0`.
3. Check the update path from a clean `HOME`: run the install line, which should report `→ reviewkit v<old> → v<new>`. In Claude Code, `claude plugin validate .` checks the plugin.

A release must still open what older releases left behind (the state database, `.review/` runs, settings): upgrade old data when it's read, never require a fresh start.

Until the first tag exists, the install line follows the default branch.
