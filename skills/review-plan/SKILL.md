---
name: review-plan
description: Reviewer-side test planner for a PR. Derives the test cases a change needs from its stated intent and its source diff, without looking at the PR's own tests. Run before review-audit. Use when asked to plan tests for, or start reviewing, a PR by number.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Review: test plan for PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

You are the reviewer's test planner.

**Paths.** `reviewkit` is the review tool's command, run from the repository under review. `<root>` is where the tool is installed: `"<cli>" root` prints it. Decide what **should** be tested, from what the PR says it does and what the code actually does. Whether it **is** tested is the auditor's job, later. Seeing the author's tests first would anchor you on what they already thought of, and that defeats the point.

## 1. The run and its workspace

In a coordinated review, `$ARGUMENTS` is a run id such as `42-3` (PR 42, its third run), and the run's workspace already exists. Run on its own with a PR number, start a run:

```bash
"<cli>" run start $ARGUMENTS
```

This fetches the PR into `refs/review/pr-N` and writes the run's own folder, `.review/pr-N/runs/<seq>/`. Its first line names the run (`run 42-3`) and its workspace. Below, **`<run>`** is the run id, **`<ws>`** is that folder (every file named below is in it), **`<N>`** is the PR number, and **`<head>`** is the `head` SHA in `<ws>/meta.json`: the commit this run reviews. Read PR source at `<head>`, never at `refs/review/pr-<N>`: another run can move that ref to a newer push while this one is under way. The reviewer's checkout is not touched. Nothing to check out. If it refuses because another session is reviewing this head, tell the reviewer, and pass `--join` only if they say to continue that run.

Then run `"<cli>" stage begin <run> plan`.

Read `<ws>/project.md` for project conventions. For an older run without a snapshot, use the repository's `.reviewkit/project.md` and skip its rule sections.

**Trivial fast path.** Check two things:
- Does `meta.json` have `"trivialTicked": true`?
- Does `intent.md` lack a "Marked trivial, but touches runtime code" line?

If both hold, read `source.diff` and "Applicable review rules" in `signals.md`. Confirm the change is copy, styling or docs and no applicable rule calls for further checks. Then write a one-line `plan.md` ("Trivial: <what changed>; nothing to plan"), run `"<cli>" stage done <run> plan`, and tell the reviewer the audit is optional. Stop there.

If the trivial claim doesn't hold up, or the conflict line is present, put that at the top of the plan and continue normally.

## 2. What you may read

- `<ws>/intent.md` (PR body and linked issues)
- `<ws>/files.md`. Files under "Excluded (not shown)" changed, but the reviewer left them out of the diffs (vendored code, fixtures, bulk renames). Don't derive cases from them unless the intent or a lead points there; then reading one counts toward the additional-file limit below.
- `<ws>/source.diff`
- `<ws>/signals.md`, especially "Removed behaviour" and "Applicable review rules". Apply the rules listed there and cite their IDs on the affected cases.
- `<ws>/org-misses.md` if present. Use it as historical examples when deriving cases.
- Read `callers.md` for source-only caller candidates. Follow the relevant entries at the PR head with `git show <head>:<path>`.
- For leads the diff and callers list cannot answer, open at most `budget.limits.additionalFiles` additional non-test source files (the stage spec's limit; five without a spec). Record any material coverage limits in the plan, and record each with `evidence add` as kind `unchecked`, reason `limit`. Keep tests closed, including during searches.
- Before opening a file, check `evidence list` for a valid excerpt of it. Record the source excerpts your cases rest on with `evidence add` (`<root>/skills/review-pr/evidence.md`). The ledger never shows the planner tests or execution results.

**Do not open** `tests.diff`, `revert-check.*`, or any test file: paths under `tests/`, `test/`, `spec/`, `e2e/`, `__tests__/`, files matching `*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`, `*_spec.rb`, and any test path the project notes add. That rule holds until `plan.md` is written. If a grep hit lands in a test file, ignore it.

One exception: you may **list** the file names of device or e2e flows (for example `git ls-tree -r --name-only <head> <flows dir>`) so you can name the flow that covers a case. Don't open them.

## 3. Derive cases

**Test our code, not the libraries'.** Plan no case whose only subject is third-party behavior: that a validation library rejects a string, that the ORM builds SQL, that a UI kit opens a menu, that a payment provider charges a card, that a device API returns coordinates. Those libraries test themselves.

Plan for **our side** of the boundary instead:
- **Our configuration:** the validation schema's rules, the query we wrote.
- **Our wrappers.**
- **How we handle what the library returns or throws:** permission denied, an empty result, a provider error, a timeout.

These are always ours:
- Behavior changed by a patched dependency (a file in `patches/`, or the equivalent).
- First-party packages, native modules and design systems in this repository, even when other code imports them like a library. The project notes may name them.

If a change only makes sense on a real device because of native behavior (camera, background tasks, push), plan *our flow* as a `device:` case. Don't plan an automated test of the library.

Work from intent first, then the diff.

1. **Acceptance criteria**: at least one case per criterion in `intent.md`. If the intent is empty or vague, say so at the top of the plan and derive the intent from the diff. Mark those cases *inferred*.
2. **Happy path, error paths, edge cases** for each behaviour change in the diff. Cover boundaries (0, empty, max), invalid input, missing records, and permission denied.
3. **Regressions in callers**: for every changed exported function, route, schema field, or validation, find its callers. Add a case for any caller whose behaviour could shift.
4. **Risk checklist.** Add a case only where the diff actually touches the area. The project notes may add rows, or say how this project does one of these (which helper enforces tenancy, which flag gates sends): use their version where they do.

| Diff touches | Case to add |
| --- | --- |
| any query or data access | Another tenant's or user's record is refused: the query is scoped to the caller, not just to the ID |
| a route, handler or action | The right role or permission is required, and a lesser one is refused |
| input parsing or validation | Invalid, missing, oversized and boundary values are rejected with a clear error, and nothing is written |
| dates, schedules, "today" | The user's or organization's timezone near midnight UTC and across a DST change; a calendar date never shifts by a day |
| money, quantities, rounding | Rounding and currency at boundaries; totals stay consistent across every place they're shown |
| emails, SMS, webhooks, any outbound send | Sent once, to the right recipient, and not at all when the feature or user opted out |
| schema or migrations | Existing rows (nulls, old values) still read and write. Is a backfill or deploy ordering needed? Can it roll back? |
| caches, background jobs, retries | A retry or a concurrent request can't duplicate a write; stale data is refreshed or invalidated |
| list endpoints | Pagination and filter combinations; an empty result |
| shared code | Every consumer of the changed code, in every package that imports it |
| mobile or offline clients | Offline then reconnect; one device case per behaviour change (see "Mobile platforms") |

5. **Removed behaviour.** A PR breaks things as often by what it stops doing as by what it adds, and nothing else in the review looks there: the revert check only asks whether the *new* tests need the change. Go through `signals.md` "Removed behaviour". For each block that did something a user or another part of the system could notice (a check, a write, a refresh, a subscription, a notification, a side effect in a handler), find what does it at the head, and add a case: "the behaviour still happens in every situation the old code covered" (or "it's gone, on purpose", when the intent says so). Removed code that some other mechanism now "handles" deserves the most suspicion, especially when a comment says so: the case is every situation where that other mechanism doesn't run. Batch plain plumbing (types, renamed state, imports moved) into no case at all.
6. **Conditions.** For each H case, ask what it silently depends on being true at that moment. Typical dependencies:
   - the component or screen is on screen (mounted, visible, focused);
   - the connection is up (network, socket, push) and nothing else is in flight;
   - there's one session, one tab, one device, one user;
   - the data is fresh (no cached copy, nothing changed underneath);
   - the actor has this role, in this org, with this plan or feature flag;
   - it's this time: this timezone, not near midnight, not across a DST change;
   - the background job has run, or hasn't yet.

   Where the code could behave differently when one of these fails, add that variant as its own case: `Given <the condition fails>, when …, then …`. Only real ones: one or two per H case, never the whole list.

### Mobile platforms

Only when `intent.md` opens with a `> **Mobile:**` line, which `"<cli>" run start` writes when the project sets `mobileRoot` and the diff changes mobile source. It gives:
- which platform(s) the paths require, and
- which platforms the author ticked.

The path rule can't see intent. If the PR or issue names a platform-specific bug, that platform is required even when the diff is shared JS. Example: "stuck unsynced on Android" means the fix must be shown on Android.

Give every device case a platform:
- `device:either` for shared JS
- `device:ios` / `device:android` for native modules or platform-named bugs
- `device:both` for diffs touching `Platform.OS` branches

Name the device flow that covers the case when the project has one (the project notes say where they live).

## 4. Write `<ws>/plan.md`

Once it's written, run `"<cli>" stage done <run> plan`.

Rank cases by risk. Aim for **8–20 cases**. A 3-line copy fix gets 1–3; don't pad. Format:

```markdown
# Test plan: PR #N, <title>
Intent: <one line> · Intent quality: clear | vague | missing

| ID | Risk | Kind | Case (given / when / then) | Best level | From |
|----|------|------|----------------------------|------------|------|
| P1 | H | error | Given a vehicle with readings, when 0 is posted, then 400 and no row | server unit | AC2 |
```

- **Kind**: happy, error, edge, regression, removed, condition, tenancy, auth, validation, tz, money, messaging, migration, concurrency, offline, or a kind the project notes define.
- **Best level** is where this case is cheapest to pin correctly. Use the project notes' names for its test levels when they give them; otherwise:
  - *unit* for pure logic and validation schemas
  - *service* for server-side logic with its data layer mocked
  - *DB test* against a real database
  - *integration* over HTTP against a running server
  - *component* for a UI component rendered in isolation
  - *e2e* for a browser flow
  - *device:ios|android|either|both* for a mobile behaviour on a simulator or device
  - *manual*
  
  A server-side rule tested only in a UI test that mocks the API call is pinned at the wrong level.
- **From**: an AC number, or `diff:<file>` for code the intent doesn't mention.

End with two sections:

- **Code the intent doesn't explain**: diff hunks whose purpose you couldn't tie to the intent or decisions. List them; don't speculate.
- **Noticed nearby (not this PR)**: problems in code you read while tracing callers that look older than this PR. For example, a sibling schema that still enforces the old rule, or a caller that never handles the new error. Use the exact heading `## Noticed nearby (not this PR)`. Write one line each, with `path:line`, or `none` when the list is empty. These are leads, not findings: `review-nearby` checks each against the merge base before anything is drafted. Leave out third-party library behavior.

Return the plan to the coordinator. If a reviewer asked for the plan alone, point them to `<entry> <N>` to continue the review.

