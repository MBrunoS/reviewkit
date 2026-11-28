---
name: review-handoff
description: Reviewer-side manual testing helper. Always preserves an actionable checklist independently of app notes; optionally prepares a pinned worktree, seeded data, or a running isolated app at the reviewer's selected level.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Prepare the reviewer hand-off

Use the spec's quoted cli as <cli>, toolRoot as <root>, run id R, workspace <ws> and pinned head. The coordinator owns lifecycle commands. Direct calls first read `<root>/skills/review-plan/references/direct.md`. Follow output.rules; direct calls read `<root>/skills/review-pr/output-rules.md`.

Read review.json (the draft source; for a draft made before v0.7 with no complete review.json, read report.md instead), report-prose.json, checklist.md, plan, audit, explanation, optional execute output and project notes when present. Neither a Running the app section nor a running app is required for the checklist. With `purpose: "testing"` there is no audit or explanation: read plan and execute output, and keep failed probes as case results, never findings. The report has already written structured manualChecks and rendered checklist.md. If genuine checks were missed, add their starting state, exact steps, expected result and broken-condition invariant to manualChecks and rerender. Preserve findings about untested H cases: the checklist never replaces them. With no remaining checks, return without a reviewer pause.

Show the CLI closeout (`"<cli>" closeout R`) and risk-ranked checks grouped by web, device and staging. Honor preparation-choice.json if the reviewer already selected a level. Otherwise offer checklist only, worktree, seeded or running, plus applicable web/device choices. Do not start, install or seed before selection. Checklist only still leaves the complete checklist for the reviewer's own dev setup. Never silently infer acceptance from a missing reply.

## Preparation levels

Never change reviewed code, even to get an install or startup working: record the failure instead. Never drive a browser, even to validate links.

Prepare at most budget.limits.checks checks (eight without a spec), H first. This limit applies to environment preparation, not whether remaining checks get written. List each unprepared check and why (limit, missing setup, unsupported platform or staging only). Record unchecked preparation work without weakening its finding. Never call an unprepared environment ready.

- **Worktree:** run `"<cli>" prepare R --install`, or join the early background preparation. It creates a detached checkout at the pinned head, installs dependencies with lifecycle scripts disabled, and returns the exact root dev/start command when package.json provides one. Read app-preparation.json, report whether installation succeeded, and show the directory, command and every limitation. With a monorepo or absent startup script, inspect the selected package's manifest and provide its exact command; if it cannot be determined, state the missing step. Do not run a startup command at this level. The command requires no project notes. Verify an existing prepared worktree belongs to this run before reusing it. Do not use another run's checkout or an execute worktree at a different head.
- **Seeded:** plus rerunnable seed scripts in `<ws>/probes/handoff-<slug>.sh` for each selected check's starting state. Scripts need documented or source-verified schema, throwaway database and test roles. If those are unknown, remain at worktree and name what is missing. Do not apply migrations or seed against the reviewer's existing database.
- **Running:** plus start only the selected server/worker/web processes on free ports with an isolated environment and a throwaway local database. Follow verified project instructions; no checkout .env or live keys. Record every background PID in `<ws>/app.pids`, keep logs in the worktree, create test role logins and scope changed flags to those users/tenants. Use one tenant unless the check is about tenancy, and a lesser role in the same tenant for permission checks. A second-session check uses another login in the same tenant in a private window; an offline check gives DevTools Network Offline/Online steps. Seed through the local API, and verify each deep link's ID with its page's GET request (200 and expected fields). Never send requests to the reviewer's server, staging or production. Device checks also read `references/device.md` before preparing bundler/network/native-build instructions.

When notes are absent, inspect package scripts, checked-in setup examples and source to discover instructions. Do not invent ports, routes, environment values, users or database setup. Stop at the highest verified level if isolation or a prerequisite is missing. Record requested level, achieved level and the exact reason for any shortfall. Live service checks remain staging-only with precise post-deploy instructions; no local live keys.

## Learn a working setup

Only after actually starting the isolated app and verifying the needed endpoints, prepare a secret-free proposed `## Running the app` section with fresh-checkout install/start commands, disposable database creation/migration, test role creation, flags, routes and device setup. Show the exact proposed text and offer to save it to `.reviewkit/project.md`. Save only after the reviewer accepts; preserve existing notes and rule sections. A future review can then reach running using those verified instructions. A failed or guessed setup never becomes project guidance. Record the commands tried and gaps in the hand-off instead.

## Checklist and pause

Preserve each generated M-number check's definition and Result/Notes fields. Append a `## Prepared environment` section to checklist.md with selected/achieved level, directory, install outcome, exact start command, missing steps, test URLs/logins/flags, seed scripts and device command where prepared. Do not put temporary URLs or passwords in the final report. For a running app, say it remains available until finish and is reachable on the network with test data only. For checklist/worktree levels, explicitly say no app was started.

Append `**Hand-off:** pending, <n> checks for the reviewer` to report-prose.json's header. Run `"<cli>" report R` and `"<cli>" check review R`. Relay the CLI closeout and show the checklist path and preparation details. Never read report.md back as source. Explain recording pass/fail/skip with `"<cli>" manual R <check> --result pass|fail|skip` or in the checklist; the run finishes without waiting for them. The device bundler belongs to the reviewer; stop it before finish removes the worktree. Finish/cleanup stops tracked processes and removes prepared worktrees, while the checklist survives trim.

Return **pause for reviewer**. The coordinator submits handoff with no next claim and waits. Do not trim or finish until results or an explicit finish request. A direct call completes its stage before waiting. If the reviewer explicitly declines any manual testing, retain pending checks and their checklist, record the decline, and return without a pause.
