---
name: review-handoff
description: Reviewer-side hand-off for a PR. Leaves the PR head running locally, the way the project's notes say, seeds the data each remaining manual check needs, and writes a checklist the reviewer clicks through (web, device, and what only staging can show). Requires the plan, audit and a draft report; normally run by review-pr.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Prepare the reviewer hand-off

Use the spec's quoted cli as <cli>, toolRoot as <root>, run id R, PR N, workspace <ws> and pinned head. The coordinator owns lifecycle commands. Direct calls first read `<root>/skills/review-plan/references/direct.md`. Follow output.rules; direct calls read `<root>/skills/review-pr/output-rules.md`.

Require plan, audit, draft report and project Running the app notes (startup, throwaway database, role sign-in, route definitions). Missing notes leave checks unprepared in the report. Older runs use .reviewkit/project.md without its rule sections. Read the draft, audit, optional execute output and intent's Mobile line.

Collect at most budget.limits.checks checks (eight without a spec), H first: remaining manual/device items, screen-visible inconclusive probes, and explanation uncertainties requiring a person. Exclude already proven cases. Extra checks stay in the report as not prepared and get unchecked evidence, reason:limit. With no checks, write no checklist and return.

Group by web, device (ios/android/either/both from the plan) and staging-only. Live service checks are staging-only: describe post-deploy steps and seed nothing. Show the full draft report and grouped checks/counts. Offer applicable web/device/both/nothing choices and explain that a device requires a bundler and simulator/emulator. Never start or seed before the reviewer chooses. Prepare only selected kinds. Nothing selected means no hand-off.

## Prepare selected checks

Never drive a browser, even to validate links. Never change reviewed code. Use only the local app you start, its throwaway database and documented test environment, with no live keys or checkout .env. Never use the reviewer's server, staging or production. Stop and record missing isolation instructions.

Reuse execute's worktree only after verifying it belongs to this run at the pinned head, or create a detached temp worktree there. Follow project notes to install, create/migrate a disposable database, and start server/worker on free ports; start web only if selected. Background processes append their PIDs to <ws>/app.pids. Note URLs; keep logs in the worktree. For device checks, also read `references/device.md` before preparing the bundler/network/native-build instructions.

Create documented role logins with test passwords printed in the checklist. Use one tenant unless checking tenancy, and a lesser role in the same tenant for permission checks. Enable changed feature flags only for review users/tenants. Seed each case's actual starting state through the API; keep rerunnable scripts in <ws>/probes/handoff-<slug>.sh.

Build deep links from the documented routes and seeded IDs. Confirm every ID through the API GET used by its page: status 200 and expected fields. The reviewer opens links; you do not.

## Checklist and pause

Write checklist.md with PR/title, web URL, selected device command, logins/passwords and exact steps/expected results. Say that the app runs until finish, is reachable on the network while running, and contains only test data with no live keys. Explain pass/fail/skip Result and Notes fields; chat results are accepted too. Read `references/example.md` only if a format example is needed.

Each risk-ranked check names kind/platform, role, deep link, exact buttons/fields/values, expected behavior and consequence if wrong. Add a “break a condition” step from a planned condition case or relevant assumption: unmounted screen, second session/tab, disconnected network or lesser role, followed by the expected invariant. Omit it only when the behavior depends on nothing beyond the click. A second session uses another login in the same tenant and a private window. For offline checks, give DevTools Network Offline/Online steps. Staging-only items retain precise after-deploy instructions.

Append `**Hand-off:** pending, <n> checks for the reviewer` to report-prose.json's header. Run `"<cli>" report R` and `"<cli>" check-review R`. Show the full draft followed by checklist, URL, logins and selected mobile command. Explain recording results in checklist or chat, and resuming with <entry> N --finish from any session. The device bundler is the reviewer's process; tell them to stop it before finish deletes the worktree. The app stops at finish; `"<cli>" cleanup N` stops it sooner and removes workspaces.

Return **pause for reviewer**. The coordinator marks handoff done and stops until results or an explicit finish request. Leave the app/workspace intact; do not trim or run finish. A direct call completes its stage before waiting.
