# The Revert Check

A test proves a change only if it fails when the change is taken away.

## What it does

The revert check runs the PR's changed tests twice in a throwaway git worktree: at the PR head, then with every **source** file put back to the merge base while tests, helpers, dependencies and config stay at the head. A test that passes at the head and fails after the revert depends on the change. One that passes either way proves nothing, unless it deliberately pins behaviour the PR must not change.

It never runs the full suite and never touches your checkout, its `.env` or the git stash. What counts as source, test, config or generated: [Path kinds](configuration.md#path-kinds). Uncommitted work and Lite have no revert check.

## In a review

`run drive` runs the check itself, with no agent. It creates a worktree at the head in the system temp folder, installs the dependencies frozen to the lockfile (**with install scripts on**), runs each changed test file with its runner and a machine-readable reporter, reverts the source, runs them again, and writes `revert-check.md` and `.json` to the workspace. The audit reads them. It takes 1 to 3 minutes, mostly the install.

- **When:** at Standard right after `run drive` takes the run, beside explain and plan; the audit waits for it. At Deep, before the session.
- **Allowed once per repository:** it runs the PR's install scripts and tests on your machine, outside any sandbox ([Safety](running-the-app.md#safety)). The first review in a repository asks once, in the TUI or in a terminal; without a yes the check doesn't run and its result says so. Never in CI.
- **Its environment** has no GitHub token, no API key and no variable named like a secret, key, token, password or credential, and none whose value is a URL with a password. Files aren't hidden: gh's token on disk stays readable.
- **A 15-minute ceiling:** the check runs in its own process group, killed whole on the ceiling or when `run drive` stops. A timeout is unavailable evidence, not a failure.
- `stages.revertCheck` in your settings turns it off.

Outside a review, run it on any two commits: `reviewkit revert-check --base <rev> --head <rev>` (`--keep` leaves the worktree). `--rerun` forces a new check for the same base and head.

## Verdicts

| Verdict | Meaning | In the report |
| --- | --- | --- |
| `detects-change` | Passed at head; an expectation failed after the revert | Verified |
| `crashed` | Failed after the revert only because the new code doesn't exist at the base (missing export) | Weak: proves the code is called, not how it behaves |
| `still-passes`, new case | Passes either way | A finding, unless a deliberate negative control or a test of behaviour the change leaves alone |
| `still-passes`, edited case | An existing test the PR changed; passes either way | The auditor reads the assertion: one that can't fail guards nothing |
| `not-run` | Skipped at head, usually needs a database | Unverified, never "passing" |
| `broken-at-head` | Failed before anything was reverted | Environment or flake, mentioned once |

When a batched run aborts (a database test, say), the check reruns the files one by one, and the report says when it produced nothing.

## Which tests it runs

Each changed test file goes to one runner (`scripts/review/runners.ts`). The first rule that applies wins: a `revert.runners` entry in `.reviewkit/config.json` ([runners](configuration.md#revert-check-runners)); an import of `node:test` or `bun:test`; the nearest runner config (`vitest.config.*`, `jest.config.*`, `.mocharc.*`); the nearest `package.json` test script or dependency. Supported: vitest, jest, node:test, mocha, bun test, and any runner that writes JUnit XML. Tests it can't run (other languages, no detectable runner, e2e suites) are listed with the reason, and the auditor reasons about them by hand ("reasoned, not run").

**Database tests** come back `not-run`. `reviewkit revert-check --database-url <url>` runs them against a local database you name; it refuses a non-local host and the URL in the repository's `.env`, and marks results inconclusive when the PR changes the schema.
