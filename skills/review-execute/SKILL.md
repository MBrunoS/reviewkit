---
name: review-execute
description: Reviewer-side executor for a PR. Starts the PR head locally, the way the project's notes say, and exercises, with real API requests, the high-risk plan cases that the PR's tests leave unverified. Requires review-plan and review-audit to have run first.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Execute $ARGUMENTS locally

Use the stage spec's quoted cli as <cli>, toolRoot as <root>, run id R, workspace <ws> and pinned head/base. The coordinator owns lifecycle commands. Without a spec, read `<root>/skills/review-plan/references/direct.md`. Follow output.rules. Direct calls read `<root>/skills/review-pr/output-rules.md`.

Require plan.md, audit.md and the project's Running the app notes. If missing, stop with the reason; cases remain unverified. Read plan/audit before selecting cases. When the spec has `purpose: "testing"`, there is no audit: see Testing runs below. Older runs use .reviewkit/project.md without its rule sections.

Choose at most budget.limits.probes cases (six without a spec), H first: missing/wrong-level tests, removed/condition cases, still-passes/crashed/not-run cases, or manual checks an API can settle. Only a request/response or database readback may prove the outcome. UI/device and live service behavior stay for a person. If nothing qualifies, write one line to execute.md and return without starting an app. Record qualifying unprobed work as unchecked, reason:limit.


## Testing runs

With `purpose: "testing"`, require plan.md and the Running the app notes only. Choose from the plan's H cases whose outcome a request/response or database readback can settle, then its M cases, within the same probe limit. Record the rest as unchecked, reason:limit. Probe, isolate and judge exactly as below. A defect is the case's result, never a finding: write it in execute.md as the case, the request and response, and the expected behavior, without categories, fixes or Nearby leads. For each case, say confirmed, defect, inconclusive or not probed, in words the report can copy. The rest of this skill's finding language doesn't apply in a testing run: no Blocker or Should fix wording, no categories.md, no copyable finding fields, and no saying which audit finding a case answers.

## Isolate and prepare

Never drive a browser, change reviewed code, call an external service, load checkout .env, use live keys, or send requests to an existing development/staging/production server. Use only the app you start and its throwaway database. If notes cannot provide this isolation, stop and record the blocker (an interactive run may ask the reviewer).

In a review ReviewKit drives, the launcher already made the worktree and installed its dependencies, install scripts included: read `<ws>/app-preparation.json` for its `path` (use it as `$app`), `installed` and `limitations`, and skip the worktree command below. When `installed` is false, install the way the notes say. Never make another checkout.

Otherwise create a detached worktree at meta.json's pinned head, never the run's `refs/review/` ref. `<N>` is the spec's `pr`, or its `target` key when it has no `pr`:

```bash
app="${TMPDIR:-/tmp}/reviewkit-app-<N>"
git worktree add --detach "$app" "<head>"
```

From $app, follow project notes to install, create/migrate a throwaway database, and start server/worker on free ports. Run processes in the background, append each PID to <ws>/app.pids, and write logs in $app. Wait for the server to answer. Obtain sessions through the documented seed/signup/helper mechanism. For tenancy, create separate tenants and request one tenant's resource from another. For permissions, use a lesser role in the same tenant. Enable flags only for the probe user/tenant, never globally.

## Probe and record

Write rerunnable <ws>/probes/<case-slug>.sh scripts; use curl with session, status code and relevant body. Print each status code before its body and cut a long body on its own (`head -c` on the body only), never the whole script's output: a result you cite must still show its status in the saved `.out`. If a conclusion rests on the app's log (no schema mismatch, no error), copy the relevant lines into `<ws>/probes/` before you return, because the app worktree and its logs are removed when the review ends. Seed data through the API and save output beside the script. If a response cannot prove no write, unchanged state or a job's effect, use SELECT filtered to the probe's user/tenant on the throwaway database. Let the app's worker handle jobs; allow about 30 seconds for their effects. Prove send gates through rows/logs, never delivery. For an unexpected 500, save the first relevant stack lines.

Judge each case:

- confirmed: response or rows match the expected behavior.
- defect: reproducible different behavior; run the probe twice.
- inconclusive: setup, credentials or another limitation prevents reaching behavior; name it.

Tie a PR defect to a changed code path. Older failures are Nearby leads with path:line, requiring merge-base proof from nearby before drafting. A result that cannot be reproduced twice or tied to the change is Should fix (“verify X”), with uncertainty explicit.

A probe that settles an open unchecked item in the ledger (`evidence.list`: for example a case plan or audit left for the running app) must also close it: record the probe as command evidence, then resolve the item as `evidence.md` shows, so the report no longer lists as unchecked what you checked. Record each relied-on probe as command evidence: script command, status/key output, commit/database/runtime environment, app worktree cwd, and exercised source inputs relative to it. Consult `<root>/skills/review-pr/evidence.md` for the API if needed.

## Deliver and stop processes

Write execute.md, normally about 30 lines, with pinned app SHA, verdict counts, defects, confirmed cases, inconclusive cases and optional `## Nearby leads`. Omit empty sections. Use categories.md and copyable finding fields: request/response, short evidence, consequence, fix and verified source link. A twice-reproduced defect in changed code meets the Blocker bar. Explain which audit finding each confirmed case answers, in words. The output must stand alone after probe files are trimmed. Read `references/example.md` only if an output example is needed.

If the app failed to start, write that outcome and unchecked evidence rather than inventing results. Stop every PID in app.pids and remove that file before returning; leave the worktree. Stop only by PID, and only processes you started: never `pkill`, `killall`, `pgrep -f` or any kill by name or pattern, which can match the person's own programs and your own shell. In a review ReviewKit drives, its launcher also stops whatever still runs in the worktree when your session ends, and leaves the worktree to the review's cleanup; a database server or container you started elsewhere is yours to stop. The coordinator validates output and completes the stage even when setup was inconclusive. Direct calls show execute.md, then run `"<cli>" cleanup --trim R --keep-audit --keep-execute`, reporting cleanup failures. Never post findings without explicit authorization.
