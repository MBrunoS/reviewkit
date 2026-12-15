# QA mode: testing a change without a code review

For testers: QA mode needs no code reading and gives no code review. It answers:

1. **What should be tested?** Cases planned from what the change says and changes, without reading its own tests.
2. **Does it work?** It probes the riskiest cases against a private copy of the app.
3. **What is left for you?** A checklist of what only a person can see (screens, devices, staging), with steps, expected results and a way to break each.

## Ask for it

Ask your agent in your own words: "QA PR 42", "what should I test in PR 42?". It runs:

```sh
reviewkit run start 42 --qa
```

It also works with a commit (`--commit <rev>`), a range (`--range <base>..<head>`), and uncommitted work with a stated purpose (`--uncommitted --intent "<one line>"`). It always tests the whole change, at Standard depth, or Deep with `--deep`.

## What it needs

A `## Running the app` section in `.reviewkit/project.md` ([Running the app](running-the-app.md)). Without it, QA mode stops before doing any work:

```
reviewkit run start: --qa needs a "## Running the app" section in .reviewkit/project.md: …
```

Ask a developer to add it, or run `reviewkit init`, which drafts it when the repository shows every step.

QA mode runs at Standard, from the TUI's start wizard or with `reviewkit run start --qa` then `reviewkit run drive`. At Deep it doesn't run in v1. Press `H` on the delivered report to get the app running with test data and a deep link per check ([Prepare the app to test by hand](running-the-app.md#prepare-the-app-to-test-by-hand-h)). Like the revert check, it runs the PR's code on your machine with no sandbox, so the first review in a repository asks once ([Running the app](running-the-app.md#safety)): ReviewKit installs the PR's dependencies, install scripts included, in a worktree of its own, then an agent session follows your notes to start the app and probe it. It never runs in CI.

## What runs

| Step | What it does |
| --- | --- |
| Plan | Lists the cases, highest risk first |
| Execute | Probes high-risk cases against an isolated app and throwaway database, never your setup, staging or production |
| Report | Writes the QA report and the checklist |
| Hand-off | Offers to prepare the checks, then waits for your results |
| Finish | Records each check's result and writes the final QA report |

## Reading the QA report

```
# QA: PR #42, Archive old projects
**6 cases · 1 failed · 2 worked · 1 couldn't tell · 1 left for a person · 1 not tested**

Manual checks: 2 (0 failed, 0 passed, 2 pending or skipped)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.
```

Sections: **Failed** (what went wrong), **Needs you** (the checks still open, riskiest first; the starting state and steps are in `checklist.md`, where you record pass, fail or skip, or tell the agent), **What was tried** (one line per probe), **Checked by hand** (cases a person's pass settled), **Not tested** (with the reason), **What it should do** and **Coverage** (what wasn't checked and why). Every case is named in one of them.

"Couldn't tell" and "not tested" never mean the case works. A QA report never says "nothing blocks": it looked for no code problems.

## Sharing the result

With your yes, the agent posts the QA report as a PR comment. `reviewkit closeout <run>` prints a summary. `reviewkit export <run> --github-check` produces a neutral check named "ReviewKit QA", separate from the code review's. SARIF and inline review comments are refused for a QA review.

In `review.json`, a QA review is version 0.9 (0.8 before the report was reordered) with `purpose: "testing"` ([review spec](review-spec.md#testing-reviews-v08-v09)).
