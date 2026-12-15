# QA mode: testing a change without a code review

For testers: QA mode needs no code reading and gives no code review. It answers:

1. **What should be tested?** Cases planned from what the change says and changes, without reading its own tests.
2. **Does it work?** It probes the riskiest cases against a private copy of the app.
3. **What is left for you?** A checklist of what only a person can see (screens, devices, staging), with steps, expected results and a way to break each.

## Start it

Pick **QA** as the purpose in the TUI's start wizard, or run:

```sh
reviewkit run start 42 --qa
reviewkit run drive <run>
```

It also works with a commit (`--commit <rev>`), a range (`--range <base>..<head>`), and uncommitted work with a stated purpose (`--uncommitted --intent "<one line>"`). It always tests the whole change, at Standard; Deep isn't available for it in v1.

## What it needs

A `## Running the app` section in `.reviewkit/project.md` ([Running the app](running-the-app.md)). Without it, QA mode stops before doing any work. Ask a developer to add it, or run `reviewkit init`, which drafts it when the repository shows every step.

Like the revert check, QA runs the PR's code on your machine with no sandbox, so the first review in a repository asks once ([Safety](running-the-app.md#safety)). ReviewKit installs the PR's dependencies, install scripts included, in a worktree of its own; then an agent session follows your notes to start the app and probe it. It never runs in CI.

Once the report is delivered, press `H` to get the app running with test data and a deep link per check ([Prepare the app to test by hand](running-the-app.md#prepare-the-app-to-test-by-hand-h)).

## Reading the QA report

```
# QA: PR #42, Archive old projects
**6 cases · 1 failed · 2 worked · 1 couldn't tell · 1 left for a person · 1 not tested**

Manual checks: 2 (0 failed, 0 passed, 2 pending or skipped)

Not a code review: the code and its tests were not reviewed, and no code findings were looked for.
```

Sections: **Failed** (what went wrong), **Needs you** (the checks still open, riskiest first; the starting state and steps are in `checklist.md`, where you record pass, fail or skip), **What was tried** (one line per probe), **Checked by hand** (cases a person's pass settled), **Not tested** (with the reason), **What it should do** and **Coverage**. Every case is named in one of them.

"Couldn't tell" and "not tested" never mean the case works. A QA report never says "nothing blocks": it looked for no code problems.

## Sharing the result

`reviewkit post <run>` shows the QA report as a PR comment and posts it only on your yes. `reviewkit closeout <run>` prints a summary. `reviewkit export <run> --github-check` produces a neutral check named "ReviewKit QA", separate from the code review's. SARIF and inline review comments are refused for a QA review.

In `review.json`, a QA review is version 0.9 (0.8 before the report was reordered) with `purpose: "testing"` ([review spec](review-spec.md#testing-reviews-v08-v09)).
