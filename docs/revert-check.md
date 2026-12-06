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

It takes 1 to 3 minutes, mostly the install. The review starts it in the background before the plan, and the audit joins it. Repeating it reuses a running or saved check for the same base and head; `--rerun` forces a new one.

Outside a PR, run it on any two commits: `reviewkit revert-check --base <rev> --head <rev>`. Add `--keep` to leave the worktree for inspection: `reviewkit revert-check --base <rev> --head <rev> --keep`.

## Verdicts

| Verdict | Meaning | In the report |
| --- | --- | --- |
| `detects-change` | Passed at head; an expectation failed after the revert | Verified |
| `crashed` | Failed after the revert only because the new code doesn't exist at the base (missing export, "is not a function") | Weak: proves the code is called, not that it behaves. A finding only when it's the sole test of a high-risk case |
| `still-passes`, new case | Passes either way | A finding, unless the auditor judges it a deliberate negative control ("stays 404") |
| `still-passes`, edited case | An existing guard updated for the new behaviour | Expected; not reported |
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

## Diff-scoped mutation check

The mutation check asks whether the changed tests notice a small change in the new behaviour. A test can detect the revert of `attempts >= limit` yet still pass with `attempts > limit`; the surviving mutant points to the missing equality case.

- **Turn it on:** set `stages.mutation` to `true` and start an interactive review with `--ultra`. It also needs `stages.revertCheck` and a PR, commit or range. Headless Phase A and uncommitted reviews skip it. Standalone: `reviewkit revert-check --base <rev> --head <rev> --mutation`.
- **What it does:** up to 12 mutations, one at a time, on changed JavaScript and TypeScript lines, run against changed test files with a `detects-change` case (15 seconds each, two minutes in all). `mutation.runners` overrides the runner, like `revert.runners`.
- **Results:** in the report header and in `mutation-check.md`/`mutation-check.json`. The auditor treats survivors as possible test gaps.

| Verdict | Meaning |
| --- | --- |
| `killed` | A test failed |
| `survived` | The tests ran and still passed |
| `timed-out` | The run exceeded its time budget |
| `not-run` | No conclusion, for example a required test wasn't collected |

## Tests

`tests/unit/review/runners.test.ts` covers runner detection and result parsing. `tests/unit/review/revert-check.test.ts` runs the whole check on throwaway repositories; jest, vitest, mocha and JUnit cases need `REVIEWKIT_E2E_INSTALL=1`.
