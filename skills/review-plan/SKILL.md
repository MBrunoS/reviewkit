---
name: review-plan
description: Reviewer-side test planner for a PR. Derives the test cases a change needs from its stated intent and its source diff, without looking at the PR's own tests. Run before review-audit. Use when asked to plan tests for, or start reviewing, a PR by number.
user-invocable: false
disable-model-invocation: true
argument-hint: <run-id | pr-number>
---

# Plan tests for $ARGUMENTS

Use the stage spec's quoted `cli` as <cli>, `toolRoot` as <root>, run id as R, and workspace as <ws>. The coordinator owns lifecycle commands. Without a stage spec, first read `references/direct.md`. Follow `output.rules` (direct calls read `<root>/skills/review-pr/output-rules.md`).

Decide what should be tested from intent and source, before seeing the author's tests. Read `meta.json`, `intent.md`, `files.md`, `source.diff`, `signals.md`, `callers.md`, `project.md`, and optional `org-misses.md`. Apply the applicable review rules from signals and preserve their IDs. Historical misses guide cases.

Read source at the pinned head/base with `git show SHA:path`. Use listed callers; beyond the diff and callers, open at most `budget.limits.additionalFiles` non-test files (five without a spec), and trace at most `budget.limits.leads` follow-up leads when the spec sets it (Standard). Excluded paths count toward that limit and need an intent or lead before opening. Reuse valid ledger excerpts; record supporting source evidence and unchecked work with reason `limit`. The evidence API guide is `<root>/skills/review-pr/evidence.md`; open it when recording evidence if the command shape is unfamiliar.

Never open tests, `tests.diff`, revert results, or execution evidence, including search hits and project-defined test paths. Test paths are every path matching the spec's `closed.tests` patterns: tests/, test/, spec/, e2e/, __tests__/, *.test.*, *.spec.*, *_test.*, test_*.py, *_spec.rb, test runner configuration such as vitest.config.ts or jest.config.js, and the project's own. You may list device/e2e flow filenames to name a covering flow, but never read them.

If `meta.trivialTicked` is true and intent has no runtime conflict warning, check source.diff and applicable rules. Only confirmed copy, styling or docs with no rule requiring investigation gets a single `Trivial: <change>; nothing to plan` line. Follow the spec's conditional skip instructions. Otherwise record the false trivial claim and continue.

Derive cases from intent, then source:

1. Cover each acceptance criterion. For vague or missing intent, say so and mark diff-derived cases inferred.
2. Cover changed happy/error paths, zero/empty/max boundaries, invalid input, missing records and denied permissions.
3. Trace changed exports, routes, fields and validation through callers; cover callers whose behavior changes.
4. Where touched, check tenant/user scoping, lesser roles, oversized input with no writes, timezone midnight/DST, rounding and consistent totals, sends once to the right recipient with opt-out gates, old schema rows/backfill/deploy order/rollback, retries/concurrency/cache freshness, pagination/filter combinations, shared consumers, and offline/reconnect behavior.
5. Account for every observable removed block in signals. Find what replaces it and cover every old situation, especially ones the replacement mechanism misses. Intentional removal needs stated intent. Pure plumbing needs no case.
6. For each H case, test one or two relevant broken assumptions: screen unmounted, connection down, concurrent tabs/devices, stale data, a different role/flag, time boundary, or job not yet run. When `spec.ultra.mediumRiskVariants` is true, do this for M cases too. Add separate Given/When/Then variants only where code can differ. For each added M variant, keep the M risk, give it a distinct case ID, and label its Kind `Broken condition` so audit can map assertions to that variant.

Test our configuration, wrappers, result/error handling, patched behavior, and packages/native modules owned by this repository. Do not plan cases solely to retest a dependency's own behavior. Device-dependent changes need our flow on a device. When intent has a Mobile line or names a platform-specific bug, read `references/mobile.md` before assigning device cases.

Write `plan.md`, ranked by risk, normally 8–20 cases (1–3 for a tiny change; no padding; at Standard, at most the number the spec gives). Include intent quality and a compact table with ID, Risk, Kind, Given/When/Then case, Best level, and From (AC or diff:path plus applicable rule IDs). Choose the cheapest level that actually covers the behavior: unit, service, DB, integration, component, e2e, device or manual. A UI test mocking the API cannot prove a server rule.

End with unexplained code tied to path:line, without guessing motives, and `## Noticed nearby (not this PR)`: one source-linked suspected older failure per line, or `none`. These are leads for nearby, not findings. Keep this heading for the CLI's empty-lead routing. At Standard, plan from the claims, removed behaviour, signals and the high-risk cases they imply; a risk past that scope gets one line under `## Needs Deep` instead of cases, and the report suggests `--deep` for it. Leave that section out when there is none. Return the artifact and case count.
