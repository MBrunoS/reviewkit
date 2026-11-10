# The Revert Check (`reviewkit revert-check`)

> **Audience:** anyone reading "verified by revert" in a report, or whose tests show up oddly in one. **Rule in one line:** a test proves a change only if it fails when the change is taken away.

## What it is

The **revert check** runs the PR's changed tests twice, in a throwaway git worktree:
1. at the PR head;
2. after putting every **source** file back to the merge base, while the tests, their helpers, dependencies and config stay at the head.

A test that passed at the head and fails after the revert depends on the change. A test that passes either way doesn't prove it, unless it's meant to pin behaviour the PR must not change.

It never runs the full suite (CI does that), and never touches your checkout, its `.env`, or the git stash.

## How it works

1. `reviewkit run start <N>` records the base and head commits in the run's `meta.json`, in `.review/pr-<N>/runs/<seq>/`.
2. `reviewkit revert-check <N>` creates a worktree at the head in the system temp folder. It installs dependencies with the repository's own package manager, picked from its lockfile: pnpm, npm, yarn or bun.
3. It runs the changed test files with vitest and a JSON reporter, then reverts the source and runs them again.
4. It writes `revert-check.md` and `revert-check.json` to the workspace, and removes the worktree.

What counts as source, test, config or generated decides what's reverted: `configuration.md`, "Path kinds". It takes 1 to 3 minutes, mostly the install. `/review-pr` starts it in the background, before the plan.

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

- **vitest only.** Each changed test file is matched to the runner that owns it: the nearest `vitest.config.*` or `vite.config.*` above it means vitest, and a nearer `jest.config.*` means jest. With no runner config at all, it's vitest if the repository depends on vitest.
- **Other runners** (jest, pytest, `go test`, RSpec…) get a "not applicable" report that lists the files. The auditor then reasons about those tests by hand and labels it "reasoned, not run".
- **Config per file.** Each file runs with its nearest vitest config. When that's wrong, for example a root config that sets up aliases, `revert.vitestConfigs` in `.reviewkit/config.json` overrides it.
- **Files the config doesn't include** are reported as "not collected", with a pointer to that override. vitest would otherwise skip them silently.
- **e2e suites** are listed and never run.

## Database tests

Tests that skip themselves without a database come back `not-run`. **`--database-url <url>`** runs them against a local database you name. It refuses a non-local host and the URL in the repository's `.env`, so it never touches a dev or staging copy. Both sides run on that one database, so when the PR changes the schema, the report marks the database results inconclusive.

## Tests

`tests/unit/review/paths.test.ts` covers the classification and the config lookup. The runner detection and the "not applicable" paths were checked on throwaway jest, Python and npm + vitest repositories (2026-10-10). `scripts/review/revert-check.ts` itself has no unit test; it's exercised by running it.
