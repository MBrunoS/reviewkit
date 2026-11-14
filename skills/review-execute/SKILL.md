---
name: review-execute
description: Reviewer-side executor for a PR. Starts the PR head locally, the way the project's notes say, and exercises, with real API requests, the high-risk plan cases that the PR's tests leave unverified. Requires review-plan and review-audit to have run first.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

> **Projects that say how to run their app.** This stage needs a `## Running the app` section in the run’s `project.md`: how to start the app from a fresh checkout, how to get a throwaway database, how to sign in as each role. Without it, stop and say so: the cases stay in the report as unverified. Use `<ws>/project.md`. For an older run without a snapshot, use the repository’s `.reviewkit/project.md` and skip its rule sections.

# Review: execute PR $ARGUMENTS

**CLI path.** Use the stage spec's absolute `cli` field as `<cli>` and its `toolRoot` as `<root>`. For a direct call without a stage spec, use the caller's resolved paths or resolve this skill file's real path and take its plugin root two directories above the skill directory. Quote `<cli>` in commands. `<entry>` is the review command for the current installation (Claude plugin `/reviewkit:review`, manual Claude `/review`, or Codex `$review`).

The audit says which plan cases nobody proved. You prove or disprove a few of them by running the PR's code and sending it requests. You exercise the backend only: no browser and no device.

## 0. Preconditions

- **The run.** In a coordinated review, or as a background agent, `$ARGUMENTS` is a run id such as `42-3`: PR 42, its third run. It's **`<run>`** below, and **`<ws>`** is the run's own folder, `.review/pr-42/runs/3/`. Every file named below is in `<ws>`, and **`<N>`** is the PR number. Run on its own with a PR number, find the run with `"<cli>" status <N>`: use the newest `active` run, its id and its `workspace`. If the PR has no active run, stop and say which stage to run first.
- Run `"<cli>" stage begin <run> execute` first. It refuses until the audit is done.
- `<ws>/plan.md` and `audit.md` must exist. If either is missing, stop and say which stage to run first. In a coordinated review, both already exist.
- Read both before choosing cases, and read the project's "Running the app" section.

## 1. Choose the cases (at most `budget.limits.probes`)

Use the stage spec's limit (six without a spec). Record each qualifying case you leave unprobed with `evidence add` as kind `unchecked`, reason `limit`. Record each probe you judge as `command` evidence: the probe script as `command`, the status line and key response as `output`, the app's commit, database and environment as `environment`, the app worktree (`$app`) as `cwd`, and the source files it exercises as `inputs`, relative to it (`<root>/skills/review-pr/evidence.md`).

Take them from the audit, H risk first:
- plan cases with no covering test, or covered only at the wrong level, including `removed` and `condition` cases;
- cases whose only test still passes after revert, `crashed`, or was `not-run`;
- "Check manually" items that an HTTP request can show.

A case qualifies only if **an API request and its response, or a row read back from the database, can show the outcome**. These do not qualify, so leave them in "Check manually" or "On device":
- anything only visible in the web UI;
- anything on mobile;
- anything that needs a real third-party call (payments, email or SMS delivery, maps). The local app runs without live keys on purpose.

If no case qualifies, write `execute.md` with one line saying so and stop. Never start the app for nothing.

## 2. Hard rules

- **Never drive a browser.** That covers the in-app browser, Claude in Chrome, Playwright, or any other way of clicking through the UI, even to "just check". UI cases go to the report's "Check manually" for a person.
- **Only the app you start.** Send requests only to the URL of the app you started from the PR head. Never the reviewer's dev server, staging, production, or any URL from `.env`.
- **Only a throwaway database.** Use the local database the project's notes say to create for this. Never the database in `.env`, which may be a copy of real data.
- **No live keys.** Start the app with the environment the notes describe, never by loading the checkout's `.env`. If the notes don't say how to avoid live third-party keys, stop and ask the reviewer.
- **Never change the code.** You exercise the PR head as it is. A probe that needs a code change is a finding, not a fix.
- **Never call a third-party service**, even when a key is lying around.

## 3. Start the app

Check the run's recorded head (`head` in `<ws>/meta.json`, not the moving `refs/review/pr-<N>`) out into its own temp worktree, so the reviewer's checkout is never touched:

```bash
app="${TMPDIR:-/tmp}/reviewkit-app-<N>"
git worktree add --detach "$app" "<head>"
```

Then follow the project's "Running the app" section, from `$app`: install, create and migrate the throwaway database, and start the server (and worker, if there is one) on free ports. Start each process in the background and append its PID to `<ws>/app.pids`, one per line, so `"<cli>" cleanup` can stop it if you can't. Write each process's output to a log file in `$app`. Wait until the server answers before probing.

Get signed-in users the way the notes say: a seed script, a signup endpoint, or a test helper. You need a session (a cookie or a token) for each role a case involves.
- For a **tenancy** case, create two separate tenants (orgs, workspaces, accounts). Create the resource in one, then request it from the other.
- For a **permission** case, add a lesser role in the **same** tenant, so that a 403 is about the role, not about a resource someone else owns.
- If the change sits behind a feature flag, turn it on for the probe's user or tenant only, the way the notes say. Never globally.

## 4. Probe

Write each probe as a small script, `<ws>/probes/<case-slug>.sh`. Use `curl -sS -w '\n%{http_code}\n'` with the session, and set up the data it needs through the API, the way a user would. Run it, and save what it printed next to it as `<case-slug>.out`.

- **Read rows back when the response can't show the outcome:** "no row written", "status unchanged", "the job ran". Use `SELECT` only, on the throwaway database, filtered to the probe's own user or tenant.
- **Background jobs** run on the app's worker, if it has one. Poll for their effect for up to about 30 s. For a send path, prove that the gate was reached or skipped, from rows or from the worker log, never by a delivery.
- **An unexpected 500** is evidence, not the end of the probe. Copy the stack trace's first lines from the server log into the `.out` file.

Judge each case:

| Verdict | When |
|---|---|
| **confirmed** | The response or rows show exactly what the case says should happen. |
| **defect** | They show something else, and that something else is reproducible: run the probe twice. |
| **inconclusive** | The probe couldn't reach the behaviour (setup failed, or it needs a third-party key the local app doesn't have). Say what blocked it. |

A **defect** is the PR's only when the failing path runs through code the diff changed. Otherwise it's a lead: list it under `## Nearby leads` in `execute.md`, one line with `path:line`. The base-proof rules in `review-nearby` apply before anything is drafted.

## 5. Write `<ws>/execute.md`

Once it's written, run `"<cli>" stage done <run> execute`. If the app wouldn't start, still write `execute.md` saying so, and mark the stage done.

Keep it to about 30 lines. It must stand alone: the probe files get deleted when the review is trimmed.

```markdown
# PR #N: executed locally
App: <head sha, 10 chars> · <n> cases: n confirmed · n defect · n inconclusive

## Defects
1. **Blocker [H]: <behavior, in words>**
   **What happens:** <the request, as one line of method + path + the relevant body fields, and the response it got>
   **Evidence:** <status, a ≤5-line excerpt of the body or rows, the server log line for a 500; "reproduced twice">
   **Why this is a blocker:** <the consequence for a real user>
   **Fix:** <where the code goes wrong, as a GitHub source link, and the expected result>

## Confirmed
- **[H] <case in words>:** `POST /api/…` as <role> → 403, no row written.

## Inconclusive
- **[M] <case>:** <what blocked it>. Still needs: <the manual step>.

## Nearby leads (omit if none)
- `path:line`: <the older failure the probe ran into>
```

Use the categories in `<root>/skills/review-pr/categories.md`:
- A reproduced defect in the PR's own code meets the Blocker bar: the probe is the failing scenario.
- A defect you couldn't reproduce twice, or can't tie to the diff, is a **Should fix** phrased as "verify X".
- A confirmed case answers the audit's finding for it. Say which finding it answers, in words, so the coordinator can drop or downgrade that finding.

## 6. Finish

Stop every process in `app.pids`, then delete the file. Leave the worktree: the hand-off reuses it if the reviewer accepts, and the trim removes it. Nothing should keep running while the reviewer decides on the hand-off.

When running in a coordinated review, leave the workspace as it is: the coordinator merges `execute.md` into the report and trims everything at the end.

When running on its own, print `execute.md` in full, then run `"<cli>" cleanup --trim <run> --keep-audit --keep-execute`. It keeps `audit.md` and `execute.md`, stops anything still listed in `app.pids`, and removes the app's worktree. **Do not post anything to GitHub.**

