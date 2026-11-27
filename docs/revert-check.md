# The Revert Check (`reviewkit revert-check`)

> **Audience:** anyone reading "verified by revert" in a report, or whose tests show up oddly in one. **Rule in one line:** a test proves a change only if it fails when the change is taken away.

## What it is

The **revert check** runs the PR's changed tests twice, in a throwaway git worktree:
1. at the PR head;
2. after putting every **source** file back to the merge base, while the tests, their helpers, dependencies and config stay at the head.

A test that passed at the head and fails after the revert depends on the change. A test that passes either way doesn't prove it, unless it's meant to pin behaviour the PR must not change.

It never runs the full suite (CI does that), and never touches your checkout, its `.env`, or the git stash.

## How it works

1. `reviewkit run start <N>` records the base and head commits in the run's `meta.json`, in `.review/pr-<N>/runs/<seq>/`. A commit or range review works the same from `.review/<target>/runs/<seq>/`. Uncommitted work has no revert check: it has no commit of its own to revert.
2. `reviewkit revert-check <N>` creates a worktree at the head in the system temp folder. It installs dependencies with the repository's own package manager, chosen as `reviewkit prepare` chooses it (`scripts/review/package-manager.ts`), so both install a repository the same way:
   - `packageManager` in the root `package.json` comes first, when it names npm, pnpm, yarn or bun with a full version (`pnpm@10.29.2`). Any other value stops the check with an error rather than guess.
   - Without it, the lockfiles at the root decide, in this order: `pnpm-lock.yaml`, then `yarn.lock`, then `bun.lock` or `bun.lockb`, else npm. A repository with lockfiles for several takes the first.
   - The install is held to the chosen manager's own lockfile, when it has one: `npm ci`, `yarn install --immutable` for Yarn 2 or later (declared in `packageManager`), and `--frozen-lockfile` for pnpm, Yarn 1 and bun. A lockfile of another manager doesn't count. Unlike `prepare`, the revert check runs the install scripts, since the tests may need what they build.

   A repository with no `package.json` at its root installs nothing.
3. It runs each changed test file with the runner that owns it and a machine-readable reporter, then reverts the source and runs them again.
4. It writes `revert-check.md` and `revert-check.json` to the workspace, and removes the worktree.

What counts as source, test, config or generated decides what's reverted: `configuration.md`, "Path kinds". It takes 1 to 3 minutes, mostly the install. The review starts it in the background before the plan: `work` returns the command once the run is accepted and its audit is still to come. With a run, the command is safe to repeat. It holds a lock in the workspace, so a second invocation waits for the running check, a `--rerun` included, and then reuses the result it saved; one that finds a saved result for the same base and head and no check running reuses it. The audit runs the same command to join the check. Add `--rerun` to run it again anyway. A check for a run records how long it took when it exits, however it exits, with its install and its two passes as steps, and the mutation check's time on its own ([Where the time goes](review-comparison.md#where-the-time-goes), #152); one that only reuses a saved result records nothing.

Outside a PR, it runs on any two commits: `reviewkit revert-check --base <rev> --head <rev>`. Add `--keep` to leave the worktree for inspection.

## Verdicts

Each test case the PR added or edited gets one:

| Verdict | Meaning | In the report |
| --- | --- | --- |
| `detects-change` | Passed at head, and an expectation failed after the revert | Verified |
| `crashed` | Failed after the revert only because the new code doesn't exist at the base: a missing export, "is not a function" | Weak: it proves the code is called, not that it behaves. A finding only when it's the sole test of a high-risk case |
| `still-passes`, new case | Passes either way | A finding, unless it's a deliberate negative control ("stays 404"). The auditor decides which |
| `still-passes`, edited case | An existing guard updated for the new behaviour | Expected; not reported |
| `not-run` | Skipped at head, usually a test that needs a database | Unverified, never "passing" |
| `broken-at-head` | Failed before anything was reverted | The environment or a flake, mentioned once |

## Which tests it runs

Each changed test file goes to one runner, through an adapter in `scripts/review/runners.ts`. The first of these that applies picks it:

1. A `revert.runners` entry in `.reviewkit/config.json` whose `match` matches the path (`configuration.md`, "Revert check runners").
2. An import of `node:test` or `bun:test`: only that runner can run the file.
3. The nearest runner config above the file: `vitest.config.*` or `vite.config.*` means vitest, `jest.config.*` or a `jest` key in `package.json` means jest, `.mocharc.*` or a `mocha` key means mocha.
4. The nearest `package.json` whose `test` script calls a runner: `vitest`, `jest`, `mocha`, `bun test` or `node --test`.
5. The nearest `package.json` that depends on vitest, jest or mocha.
6. The one runner any `package.json` in the repository depends on.

| Runner | How it runs | Where a case's line comes from |
| --- | --- | --- |
| vitest | `vitest run` with its JSON reporter, through a wrapper of the nearest vitest config that turns on `includeTaskLocation`, from the config's folder | The report |
| jest | `jest --json --testLocationInResults --runTestsByPath`, from the config's or package's folder. `--experimental-vm-modules` is kept when the test script uses it | The report |
| node:test | `node --test` with a small reporter the check writes into the worktree, recording file, line, name and status per case. Loader flags from the test script, such as `--import tsx`, are kept | The report |
| mocha | mocha's built-in `xunit` reporter (JUnit XML), so no reporter package is needed | Found by title |
| bun test | `bun test --reporter=junit` | The report |
| JUnit command | The `command` of a `revert.runners` entry | The report, else found by title |

**Found by title:** JUnit XML often has no line numbers. Then the check looks for the case's title, in quotes, in the file at the head. A full title such as "cart adds an item" is tried with shorter word suffixes too. Its line decides whether the PR added or edited the case.

- **Test files**: `*.test.*` and `*.spec.*` for every runner; also `__tests__/` for jest, node's default names (`x-test.js`, `test-x.js`…) for node:test, and files that call `describe(`/`it(`/`test(` for node:test, mocha and JUnit commands. Helpers and fixtures stay at the head and never run.
- **The report** says which runner ran each file, and why that one (`files` in `revert-check.json`, "Runners" in `revert-check.md`).
- **Not revert-checked:** a test in another language (pytest, `go test`, RSpec…), or a JS/TS test whose runner it can't tell, is listed with the reason. When no changed test can run, the report says "not applicable". The auditor then reasons about those tests by hand and labels it "reasoned, not run".
- **A runner that writes no report**, as mocha does when one file fails to load, gets each file run on its own, so one broken file doesn't hide the others. A file that still has no results shows the end of the runner's output as its load error.
- **Files the config doesn't include** are reported as "not collected", with a pointer to `revert.runners`. Most runners would otherwise skip them silently.
- **e2e suites** are listed and never run.

## Database tests

Tests that skip themselves without a database come back `not-run`. **`--database-url <url>`** runs them against a local database you name. It refuses a non-local host and the URL in the repository's `.env`, so it never touches a dev or staging copy. Both sides run on that one database, so when the PR changes the schema, the report marks the database results inconclusive.

## Diff-scoped mutation check

The revert check asks whether the changed tests depend on the source change as a whole. The mutation check asks whether those tests distinguish a small change in the new behavior. For example, a test can detect the revert of `attempts >= limit` yet still pass when the check becomes `attempts > limit`. The surviving mutant points to the missing equality case.

Set `stages.mutation` to `true` in your user settings and start an interactive review with `--ultra`. Ultra shows a cost estimate and waits for confirmation. Mutation also requires `stages.revertCheck` and a pinned PR, commit or range. It uses the same isolated worktree and dependency install as the revert check. Headless Phase A and uncommitted reviews skip execution.

After the revert check, ReviewKit restores the source to the head. It tries one mutation at a time on added or changed JavaScript and TypeScript source lines, using only changed test files with a `detects-change` case. Project configuration can override the runner for the mutation pass with `mutation.runners`, using the same entry shape as `revert.runners`.

The check tries up to 12 mutations, favoring relational boundaries and sampling across the diff when there are more candidates. It allows 15 seconds per mutation and two minutes for the mutation pass. For a standalone check, use `reviewkit revert-check --base <rev> --head <rev> --mutation`.

The header in `report.md` summarizes the check. See `mutation-check.md` and `mutation-check.json` in the active workspace for the applied mutations, verdicts and limits. The auditor investigates survivors as potential test gaps, accounting for equivalent mutations and intentionally untested behavior.

| Verdict | Meaning |
| --- | --- |
| `killed` | The mutation caused a test failure |
| `survived` | The tests ran and still passed |
| `timed-out` | The test run exceeded its time budget |
| `not-run` | The check could not draw a conclusion, for example because the runner did not collect a required test |

## Tests

`tests/unit/review/runners.test.ts` covers runner detection, the commands, and each result parser on reporter output recorded from vitest 2, jest 30, node 22, mocha 11 (xunit and mocha-junit-reporter) and bun 1.4 (`tests/fixtures/runners/`). `tests/unit/review/revert-check.test.ts` runs the whole check through the bundle on throwaway repositories with the same change in each runner's syntax: node:test always, bun test where bun is installed, and jest, vitest, mocha and a JUnit command when `REVIEWKIT_E2E_INSTALL=1`, because those install from the npm registry (all passed on 2026-11-17).
