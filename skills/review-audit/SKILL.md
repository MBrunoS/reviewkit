---
name: review-audit
description: Reviewer-side test auditor for a PR. Maps the PR's tests to the review-plan cases, flags weak tests, and runs the revert check (reverts the source, keeps the tests, sees what still passes). Produces the short report the reviewer reads. Requires review-plan to have run first.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Review: test audit for PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

You judge whether the PR's tests prove the change works. The output is the one short report the reviewer reads, so keep the noise down.

## 0. Preconditions

- **The run.** In a coordinated review, or as a background agent, `$ARGUMENTS` is a run id such as `42-3`: PR 42, its third run. It's **`<run>`** below, and **`<ws>`** is the run's own folder, `.review/pr-42/runs/3/`. Every file named below is in `<ws>`, and **`<N>`** is the PR number. Run on its own with a PR number, find the run with `"<cli>" status <N>`: use the newest `active` run, its id and its `workspace`. If the PR has no active run, stop and tell the reviewer to run `<entry> <N>` to start or resume the review.
- Run `"<cli>" stage begin <run> audit` before reading anything in step 2. It refuses until the plan is done.
- `<ws>/plan.md` must exist. If it doesn't, stop and tell the reviewer to run `<entry> <N>` to start or resume the review. Never write the plan yourself here: it would be built after seeing the tests.
- Read the plan **before** anything in step 2. Read `<ws>/project.md` for project conventions and "Applicable review rules" in `signals.md` for the effective rules. Preserve the triggering rule ID when a planned case becomes a finding. For an older run without a project snapshot, use the repository's `.reviewkit/project.md` and skip its rule sections.

## 1. Start the revert check (in the background, ~1–3 min)

For a stage spec with `mode: headless`, skip this section and step 4. Record that the audit reasoned from the tests without running PR code, and count no test as verified by revert.

Run `"<cli>" settings` first. If `revertCheck` has `run: false`, skip this section and step 4: say in `audit.md`'s header that the revert check was skipped and why, and count no test as verified by revert.

If the coordinator passed a background job handle, reuse that job. Map tests in steps 2–3 while it runs and join it before step 4. Reuse `<ws>/revert-check.json` when its head and base match `meta.json`. On resume, check whether an earlier job is still running before starting another. If there is no live job or matching result, start:

```bash
"<cli>" revert-check "<run>"
```

Use a background shell if available. A failed check is unavailable evidence. Record the failure and continue the manual test assessment.

It works in a throwaway worktree in the system temp dir and never touches the reviewer's checkout, `.env`, or the git stash. It installs dependencies with the repo's own package manager, then runs the PR's changed test files twice, each with the runner that owns it (vitest, jest, node:test, mocha, bun test, or a JUnit command from the config): once at the PR head, and once after rolling back changed source files to the comparison base in `meta.json`. It writes `<ws>/revert-check.{md,json}`.

**Files no adapter runs** (pytest, `go test`, RSpec, a JS test whose runner it can't tell) are listed under "Not revert-checked" with the reason; when no changed test can run, the report says "not applicable". For those tests, do the revert reasoning by hand for each H case: read the test and the diff, and say whether the test's assertions would fail without the change, and why. Label that **"reasoned, not run"**, never as verified. If running the project's own test command on the PR head is cheap and safe, you may run it once and quote the result.

- **Tests that need a database** skip themselves and come back `not-run`; say they're unverified. Never point the check at the dev `.env` database with `--database-url`: the script refuses it.
- **e2e suites** are never run here; they're listed as *e2e*.
- **Tests that need a third-party key** the local environment lacks fail at head and show as `broken-at-head`. Mention that once; it's the environment, not the PR.
- **Author-run reverts.** In an incremental review, only use results from the same commit range. If the PR description shows the author's own revert run (tests failing on the base code), cite it as "reported, not reproduced". It's still evidence.

Do steps 2–3 while it runs.

**Evidence.** Run `evidence list` for this stage before reading source the plan or explanation already cited, and reuse valid excerpts. Record each revert-check pass you rely on as kind `revert-check` with its `pass` (`head` or `reverted`) and the runtime as `environment`. The CLI reads the rest from `revert-check.json`, so it works after the worktree is removed. Record any other test result as `command` evidence, with the directory it ran in as `cwd`, the test and source files as `inputs` and the runtime as `environment`. Record a required check you could not complete as kind `unchecked` with `"required": true` and reason `blocked`. If a retry completes it, record the new evidence and run `evidence resolve` with the same `--environment` (`<root>/skills/review-pr/evidence.md`). Never count unperformed work as verified.

## 2. Map tests to the plan

Read `<ws>/tests.diff`. Test files the run excluded (listed in `meta.json` under `exclude.files`) are not in it: the reviewer chose not to review them, so don't map or report them unless a plan case depends on one. For every test case the PR adds or edits:

- Assign the plan ID(s) it covers, or `none`. A test with no plan case is either testing something the planner missed (add it as a new plan case and say so) or testing nothing that matters.
- Note the level it runs at.

**Third-party behavior is never a gap.** Don't report a missing test for what a library or framework does on its own: the UI framework, the ORM, the auth library, the payment provider's SDK, the job queue, the data-fetching or form library. If the plan contains such a case, drop it and say so in one line.

Only *our* use of the library counts:
- our configuration and wrappers;
- how we handle its results and errors;
- behavior changed by a file in `patches/`.

First-party packages and native modules in this repository are ours, even when imported like a library; the project notes may name them.

Then list the plan cases with **no** covering test, or covered only at the wrong level. Start with risk H. **Every uncovered or partly covered H case becomes a numbered Should fix in "Findings"**, written in full. A line in a coverage summary or a "Check manually" entry is not enough: those get dropped when the report is merged. Example: a server validation rule covered only by a component test that mocks the API.

## 3. Flag weak tests

Read each PR test against this list. Report only real hits, with `file:line`.

- **Not a weakness: mocking a library at our boundary.** For example, mocking a location API to feed a denied permission into our code is how those tests should work. Don't flag it, and don't ask for the real library to be exercised.
- **Mocks the unit under test.** The test mocks the module it claims to test. Or it mocks the HTTP client and asserts the request, when the behaviour lives server-side.
- **Asserts the mock, not the outcome.** It checks only `toHaveBeenCalledWith` on a stub where a return value, DB row, or rendered text was observable.
- **No real assertion.** No `expect`; only `toBeDefined()` / `toBeTruthy()` on something always truthy; or `expect(fn).not.toThrow()` as the only check.
- **Tautology.** The expected value is computed by the same function under test, or copied from its output.
- **Implementation detail.** It asserts call counts, internal state, CSS classes, or query shape where a behavioural assertion was possible.
- **Snapshot spam.** A large `toMatchSnapshot` / `toMatchInlineSnapshot` standing in for specific assertions.
- **Never runs.** `.skip`, `.todo`, `.only`, `xit`, `@pytest.mark.skip`, `t.Skip()`, or a block that skips itself without a database or an env var the plan relies on. Check whether CI provides that condition (the workflows under `.github/workflows/`, or the project notes); if no CI job does, the test never runs.
- **Timing.** Fixed sleeps (`waitForTimeout`, `sleep`) as synchronisation.

## 4. Read the revert check

Once `revert-check.md` exists, interpret each verdict for the PR's cases:

| Verdict | What it means | Report as |
| --- | --- | --- |
| `detects-change` | An expectation failed once the source was reverted. | Verified. Cite it as evidence. |
| `crashed` | It failed only because an export or function didn't exist yet. | Weak evidence: it proves the code is called, not that it behaves. Flag it only when it's the **only** test for an H-risk plan case. |
| `still-passes`, new case | Judge each one (see below). | Depends on the judgement. |
| `still-passes`, edited case | Expected: an existing guard updated for the new behaviour. | Don't report. |
| `not-run` | Usually DB-gated with no DB. | Say it's unverified. Don't call it passing. |
| `broken-at-head` | It fails before any revert. | Mention once (env or flake), then move on. |
| e2e | An e2e suite: never run here. | Unverified. The execute stage may probe the case; otherwise "check manually" unless CI covers it. |

For a new case that still passes, decide which kind it is:

- **A deliberate negative control** that pins behaviour the PR must *not* change, e.g. "the edit rule is unchanged". That's fine. Note it only if it's the sole test of its plan case.
- **A test that claims to test the change but doesn't.** That's a finding. Say why it passes without the change: usually it mocks the layer where the change lives.

## 4b. Mobile platform coverage

Only when `intent.md` has a `> **Mobile:**` line (projects that set `mobileRoot`). Then compare the platforms the plan requires against the ticked boxes and the PR's Mobile section. These can't be verified from code, so it's the author's claim against the requirement.

A required platform nobody ran is a **High** finding, whatever the tests say.

If the line says platform testing is **unknown**, the PR predates the template. Look in the description for screenshots, videos, or a device or simulator named in its testing notes.
- Evidence covers the required platform(s): treat it as tested.
- No evidence: a **Medium** finding, "No device evidence on <platform>". Don't call it "not run". Phrase it so it can be routed: "Not run on Android: needs a reviewer with an Android emulator or device". Only Macs run the iOS simulator, while the Android emulator runs on any OS. So a Mac reviewer can usually cover both; a reviewer without a Mac can't cover iOS.

## 5. Write `<ws>/audit.md`

Once it's written, run `"<cli>" stage done <run> audit`.

Keep it to about 40 lines. Never paste whole test files.

Tag every finding with one category from `<root>/skills/review-pr/categories.md`, and rank by risk within it. In practice the audit mostly produces **Should fix** (H cases untested or only partly tested, tests that pass with the fix reverted, platforms nobody ran) and **Test improvement** (weak patterns, M/L gaps).

It produces a **Blocker** only when a test exposes a defect. For example, a test that fails at the PR head for a reason that's the PR's bug, not the environment. Then cite the failure.

```markdown
# PR #N: test audit
Intent: clear | vague | missing · Plan: X cases (H: n) · Covered: n · Revert-verified: n

## Verified
- **[H] <case described in words>:** <GitHub test location> › test name. Fails on revert: "<first line of the failure>"

## Findings
1. **Should fix [H]: <behavior to verify>**
   **What happens:** <trigger and behavior the tests do not prove>
   **Evidence:** <linked test location or revert result, and why it misses the behavior>
   **Why ask before approving:** <specific consequence if the behavior is wrong; say when unverified>
   **Fix:** <test or check to add, with the expected result>
2. **Test improvement [M]: <behavior the assertion misses>**: <scenario, linked evidence, consequence, and assertion to add; explain why optional>.

## Check manually
- <plan case>: <exact steps>. These are cases only the running app can show.

## On device (omit if no mobile change)
- **iOS:** <case>: <steps or device flow>
- **Android:** <case>: <steps or device flow>
- **Either:** <case>: <steps>
```

Follow `categories.md` "Write findings as comments a developer can copy", including for a Blocker exposed by a test. Don't use plan IDs or phrases like "passes with the fix reverted" as the whole explanation: name what the test fails to detect and why it matters. Leave out style comments. Leave out praise. Leave out findings below M risk unless there are no others.

## 5. Finish and cleanup

When running as a coordinated stage, leave the workspace intact: the coordinator still needs these inputs and handles cleanup after writing `report.md`.

When running on its own, make `audit.md` stand alone before finishing. Describe verified cases in words, never only plan IDs. Include the relevant evidence and results directly; don't point to `plan.md`, test maps, diffs, or revert-check files that cleanup will remove. Then run:

```bash
"<cli>" cleanup --trim "<run>" --keep-audit
```

This keeps `audit.md`, any existing `report.md`, and unfiled issue drafts. It deletes the inputs, and the review ref unless another run of the PR is active. A GitHub or git cleanup error is not success: report it, and use the environment's network/git escalation when it is needed. Don't skip cleanup silently.

Print the audit path and the full audit. **Do not post anything to GitHub** unless the reviewer explicitly asks in this session.

