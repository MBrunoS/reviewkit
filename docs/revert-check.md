# The Revert Check (`reviewkit revert-check`)

A test proves a change only if it fails when the change is taken away.

## What it is

The revert check runs the PR's changed tests twice in a throwaway git worktree:
1. at the PR head;
2. with every **source** file put back to the merge base, while tests, helpers, dependencies and config stay at the head.

A test that passes at the head and fails after the revert depends on the change. One that passes either way proves nothing, unless it deliberately pins behaviour the PR must not change.

It never runs the full suite and never touches your checkout, its `.env` or the git stash.

## How it works

1. `reviewkit run start <N>` records the base and head in the run's `meta.json`. Commit and range reviews work the same; uncommitted work has no revert check.
2. `reviewkit revert-check <N>` creates a worktree at the head in the system temp folder and installs dependencies, frozen to the lockfile, with the package manager `reviewkit prepare` would pick (`packageManager` in the root `package.json`, else the root lockfile). Unlike `prepare`, it runs install scripts.
3. It runs each changed test file with its runner and a machine-readable reporter, reverts the source, and runs them again.
4. It writes `revert-check.md` and `revert-check.json` to the workspace and removes the worktree.

What counts as source, test, config or generated: [Path kinds](configuration.md#path-kinds).

It takes 1 to 3 minutes, mostly the install. Repeating it reuses a running or saved check for the same base and head; `--rerun` forces a new one.

## In a review ReviewKit runs

A review started from the TUI, or with `reviewkit run start` then `reviewkit run drive`, has no agent start the check: the launcher (`run drive`) runs it itself, with no agent involved.

- **When:** at Standard it starts right after `run drive` takes the run, beside the explain and plan session, and the audit's session waits for it. At Deep it runs before the single session. A trivial candidate gets it once the plan has kept the audit. Lite and uncommitted work have none.
- **Allowed once per repository:** the check installs the PR's dependencies, with their install scripts, and runs its tests on your machine, outside any sandbox; the same answer lets a Standard review or QA run its app ([Running the app](running-the-app.md#safety)). The first review in a repository asks once: the TUI before it starts or runs a review (`R`), and `reviewkit run start` and `reviewkit run drive` when they run in a terminal. Only a yes is recorded, for that repository (by its `origin`), in `pr-code.json` in your config folder beside `settings.json`, where the audit, explain and report sessions can't write (the execute session has a free shell, so it could). The question isn't asked of an agent's own shell. Without it the check doesn't run, and its result says why: `not allowed in this repository yet`.
- **Never in CI:** `run drive` decides from its own environment, and records why in the result.
- **Its environment** has no GitHub token, no API key of either host, no variable named like `*API_KEY`, `*_KEY`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*_PASS*`, `*_PWD`, `*CREDENTIAL*`, `*_AUTH*`, `*_DSN`, `AWS_*` or `npm_config__auth*`, and no variable whose value is a URL with a password in it, such as a proxy's. Files are not hidden: gh's token on disk stays readable.
- **A 15-minute ceiling:** the check runs in its own process group. On the ceiling, or when `run drive` is stopped (ctrl-c, a closed terminal, or its own exit), the whole group is killed and the launcher removes the check's worktree (`reviewkit cleanup` and `cleanup --purge` remove any it misses). A check that times out is unavailable evidence, not a failure. A check left running by a `run drive` that was killed outright is waited for by the next one, up to the same ceiling counted from its start, then killed.
- **What the audit reads:** `revert-check.md` in the workspace holds the result, or why there is none. The audit's spec names the file; the agent session never runs the check itself.

Your setting `stages.revertCheck` still turns it off. Treat a review of a stranger's PR as you would checking out their branch and running its tests.

Outside a PR, run it on any two commits: `reviewkit revert-check --base <rev> --head <rev>`. Add `--keep` to leave the worktree for inspection: `reviewkit revert-check --base <rev> --head <rev> --keep`.

## Verdicts

| Verdict | Meaning | In the report |
| --- | --- | --- |
| `detects-change` | Passed at head; an expectation failed after the revert | Verified |
| `crashed` | Failed after the revert only because the new code doesn't exist at the base (missing export, "is not a function") | Weak: proves the code is called, not that it behaves. A finding only when it's the sole test of a high-risk case |
| `still-passes`, new case | Passes either way | A finding, unless the auditor judges it a deliberate negative control ("stays 404") or a test of behaviour the change leaves alone |
| `still-passes`, edited case | An existing test changed by the PR; passes either way | Usually an updated guard, but the auditor reads the assertion: one that can't fail guards nothing |
| `not-run` | Skipped at head, usually needs a database | Unverified, never "passing" |
| `broken-at-head` | Failed before anything was reverted | Environment or flake, mentioned once |

## Which tests it runs

Each changed test file goes to one runner (`scripts/review/runners.ts`). The first rule that applies wins:

1. A `revert.runners` entry in `.reviewkit/config.json` whose `match` fits the path ([Revert check runners](configuration.md#revert-check-runners)).
2. An import of `node:test` or `bun:test`.
3. The nearest runner config (`vitest.config.*`, `jest.config.*`, `.mocharc.*` or a `package.json` key).
4. The nearest `package.json` test script or dependency that names a runner.

Supported runners: vitest, jest, node:test, mocha, bun test, and any JUnit-XML command set in `revert.runners`. When a report has no line numbers (often JUnit XML), the check finds the case by its title in the file.

Test files are `*.test.*`, `*.spec.*` and each runner's own conventions. The report says which runner ran each file and why. Tests it can't run (other languages, no detectable runner, not collected by the config, e2e suites) are listed with the reason, and the auditor reasons about them by hand ("reasoned, not run").

## Database tests

Tests that skip without a database come back `not-run`. `reviewkit revert-check --database-url <url>` runs them against a local database you name. It refuses a non-local host and the URL in the repository's `.env`. When the PR changes the schema, database results are marked inconclusive, since both passes share one database.

## Tests

`tests/unit/review/runners.test.ts` covers runner detection and result parsing. `tests/unit/review/revert-check.test.ts` runs the whole check on throwaway repositories; jest, vitest, mocha and JUnit cases need `REVIEWKIT_E2E_INSTALL=1`.
