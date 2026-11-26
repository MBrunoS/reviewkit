# QA mode: plan, execute and hand-off without code findings (#59)

Part of #60. Give people who test rather than review code (QA) the blind
plan, the probes against the running app and the manual checklist, without
explain, audit, nearby or code findings. Code-review runs, their stage specs
and their exports stay byte-for-byte unchanged.

## Decisions

1. **One user-facing term, neutral internals.** `scripts/review/testing.ts`
   holds `TESTING_NAME = 'QA'` and `TESTING_FLAG = 'qa'`. Since #122 a run's
   purpose is its run profile (`profileOf(run)` in profiles.ts), not an
   `isTestingRun(run)` check.
   Code, JSON and skills say "testing run" (`purpose: 'testing'`), never "qa".
   The run records it as `RunConfig.purpose: 'testing'` in `config_json`.
   There is no DB migration, and an absent purpose means a code review.
2. **Sequencing.** `run start N --qa` skips these stages from the start, with
   reason `TESTING_NAME + ' run: no code review'`: explain, second-explain,
   audit, nearby and lenses. What remains is plan → execute → report → handoff
   → finish. Report stays because it is `REQUIRED`. In a testing run it writes
   the QA report, `review.json`, `manualChecks` and `checklist.md`, which the
   hand-off reads.
   - `PREREQUISITES.execute` becomes `['plan', 'audit']`. Otherwise a skipped
     audit lets execute start before the plan. In a code review this changes
     nothing, because audit already needs plan.
   - `executeOnDemand` never skips execute in a testing run.
   - `--qa` runs execute and handoff even when the reviewer's settings turn
     them off. The flag asks for exactly those stages, and the status line
     names the override. `subagents` is still respected.
   - The revert check never starts, because it needs a pending audit. Lifecycle
     and verification see no findings.
3. **Level.** A testing run is Standard, or Deep with `--deep`. It has no
   routing or Ultra confirmation, and never takes the trivial fast path
   (`trivialTicked: false`).
   - `--lite` and `--ultra` are refused, since Lite skips plan, execute and
     hand-off.
   - `--since-last` is refused. `--full` is accepted, and every testing run is
     already full.
   - A testing run is never incremental and never builds on a code review.
4. **Refusal before any tokens.** In `run-start.ts` `main()`, after parsing
   arguments and inferring the target, and before `startReview` (which runs
   `gh pr view` or fetches), the CLI checks `projectRunsApp(repoRoot())`. On
   false it exits 1 with:
   `reviewkit run start: --qa needs a "## Running the app" section in .reviewkit/project.md: QA tries the change in a running copy of the app, and that section says how to start one. Add it (docs/running-the-app.md shows what goes in it), or review the code instead without --qa.`
   The same block also refuses, with exit 2:
   - uncommitted work without `--intent`, because QA needs a stated intent;
   - `--lite`, `--ultra` and `--since-last`.
   `review --headless` and `watch` gain no flag: headless never runs reviewed
   code.
5. **Execute from the plan.** In a testing run, the execute spec gains
   `purpose: 'testing'`, and its inputs drop `audit.md`. A code run's spec gains
   no key.
   - The skill gets one branch. It selects plan H cases whose outcome a request,
     response or database readback can settle, then M cases, within
     `budget.limits.probes`. Unprobed cases are recorded as unchecked
     (`limit`).
   - Each case is judged confirmed, defect or inconclusive, exactly as today.
     A defect is not a finding: execute.md records it as the case result, with
     its request, response and expected behavior.
   - The report and handoff specs similarly drop `explain.md` and `audit.md`
     and carry `purpose`.
6. **Report and finish.** `review-report` gets one line: with `purpose:
   'testing'`, follow `references/testing.md` instead.
   - The QA report prose is `summary` (what the change should do, from the
     intent, in plain words), `cases`, `manualChecks`, plus optional `header`,
     `notes` and `usage`. It has no findings, `details`, How it's built or
     reading guide.
   - `finding add` refuses on a testing run.
   - `review-finish`: a pass, fail or skip stays as the check's `result`. A
     failed check never becomes a finding. There are no issue drafts. `--post`
     posts the rendered QA report after an explicit yes, as today.
7. **Contract: `specVersion` 0.8.** An optional field on 0.7 would be
   dishonest. The documented promise tells v0.7 consumers to tolerate additive
   fields, so they would read a findings-less record as "0 blockers, nothing
   blocks". A new version makes them refuse instead.
   - v0.8 is v0.7 plus required `purpose: 'codeReview' | 'testing'`.
   - A testing record has `findings: []`, a zeroed and non-blocking `verdict`
     (still required by every reader), `changes: []`, `readingGuide: []`, and
     `level` set to `standard` or `deep`.
   - It also carries `testing.cases[]`. Each case has `id` (unique), `title`,
     `risk`, `scenario` (Given/When/Then in words), and `probe`, which is
     `confirmed`, `defect`, `inconclusive` or `notProbed`. `evidence` is
     required unless `notProbed`. Optional `manualCheck` must name an existing
     M-check.
   - `check review` enforces all of this.
   - In this change, ReviewKit writes 0.8 only for testing runs. Code reviews
     keep writing 0.7, and v0.1–v0.7 records keep validating and reading.
     `readReview` and `renderReview` accept 0.7 and 0.8.
8. **Delivery.** No delivery view of a testing review may print a verdict line,
   "nothing blocks" or "no asks".
   - **QA report and `render`.**
     - Heading: `# QA: <subject>, <title>`.
     - Outcome line: `**N cases · n failed · n worked · n couldn't tell · n
       for a person (n pending)**`.
     - Then the fixed line `Not a code review: the code and its tests were not
       reviewed, and no code findings were looked for.`
     - Sections: failed cases (expected vs observed); What it should do; a
       Cases table (risk, case, how it was checked, result); Check by hand,
       linking the checklist; Not checked; budget; usage.
     - No Skipped line and no Standard note.
   - **`check report`** gets a testing branch. It checks the heading, the
     outcome line, the fixed line, that every case appears, and the checklist
     link.
   - **`closeout`** prints these lines:
     - the QA outcome line;
     - one line per failed, couldn't-tell and pending-H item;
     - the fixed line;
     - the report path and command.
   - **`export --sarif`** is refused. An empty SARIF run reads as clean, and
     uploading it can close earlier ReviewKit alerts.
   - **`export --inline-review`** is refused, because inline comments anchor
     findings to diff lines.
   - **`export --github-check`** produces a neutral check named
     `ReviewKit QA` (separate from the code review's check). Its title is the
     outcome line, and its summary holds the fixed line, the cases and the
     pending checks.
   - The refusals exit 1 with: `<adapter> carries code findings; a QA review
     has none. Use render, closeout or --github-check.`
9. **History stays code-review only.** One SQL predicate excludes testing runs
   from all of these:
   - `lastFinished` (incremental base, "no new commits");
   - `reviewOfHead` (headless and `watch` skipping a reviewed head);
   - lifecycle's earlier-runs query, so a QA run never resolves findings;
     finishing a testing run records no lifecycle rows;
   - `liteRunsToEscalate`;
   - the `usageHistory` and `stageHistory` estimate training;
   - stage-yield.

   Stats keep testing runs with `settings.purpose`. The stats schema tolerates
   extra keys, so only the description is added. `status` labels them
   `TESTING_NAME`. The one-active-run-per-head lock is shared.
10. **Targets.** Commit (`--commit`), range (`--range`) and uncommitted targets
    already exist (#57's target keys are in `target.ts`). QA covers a PR, a
    commit, a range, and uncommitted work with `--intent`. This change does not
    touch target resolution or build further #57 work.

## Where the term appears (rename checklist)

- **Read from the constants:**
  - the CLI flag and its `run start` usage line;
  - the refusal and level messages;
  - the skip reason;
  - the QA report heading and outcome line;
  - closeout;
  - the check name and title;
  - the adapter refusals;
  - the `status` label;
  - the `finding add` refusal.
- **Hand-written:**
  - `skills/review`: argument hint, description and request-table row ("QA
    this PR", "what should I test?", "test it without a code review");
  - `docs/testing-a-change.md`: title and body (the filename is neutral);
  - the entries and links in `docs/README.md` and the root `README.md`;
  - the one-line links in `running-the-app.md`, `the-report.md`,
    `how-it-works.md` and `review-spec.md`.
- **Regenerated on a rename:** the v0.8 fixtures
  (`tests/fixtures/reviews-v0.8/*`), whose Markdown is compared byte-for-byte.
- **Not the term:** the JSON (`purpose: 'testing'`), skill branches and
  internal identifiers.
- **Costly to rename after release:** the JSON value, and the skip reason.
  Stored runs keep the skip reason in `stages.reason`, and testing reviews keep
  it in `coverage.skipped`, so old records keep the old name.

## Implementation order

1. Write failing tests:
   - `testing.ts`, plannedSkips and the prerequisites;
   - the run-start refusals;
   - the specs for execute, report and handoff in both modes, with code specs
     deep-equal to today's;
   - the history predicates.
2. Implement those, plus `RunConfig.purpose` and `finding add`'s refusal.
3. Add the 0.8 schema, check-review rules, the testing render path in
   `report.ts`, check-report, delivery and adapters. Share the checklist code
   with the code path by extracting it unchanged.
4. Update the skills: the `review` mapping, and the testing branches in
   execute, report (`references/testing.md`), handoff and finish.
5. Write the docs: the new page; links from the docs index, README,
   running-the-app, the-report, how-it-works and review-spec (v0.8); the
   stats-schema description.
6. Add fixtures in `tests/fixtures/reviews-v0.8/`: draft, and final with
   results, each JSON with byte-for-byte Markdown.

## Verification and boundaries

- **Tests:** Vitest behavior tests in `tests/unit/review` must cover:
  - QA sequencing, and execute never before plan;
  - the refusal without Running the app, before `gh` or git fetch runs;
  - execute from the plan without an audit;
  - unchanged code-review specs, skips and exports, with existing fixtures
    byte-identical;
  - render, closeout, check report and each adapter on a testing review;
  - v0.1–v0.7 records still validating and rendering;
  - QA runs invisible to incremental, lifecycle and estimates.
- **Commands:** run `pnpm test`, `pnpm typecheck`, `pnpm build` and
  `git diff --check`. `dist/reviewkit.mjs` is tracked, so `pnpm build` must
  run last.
- **Known failures:** two baseline failures are expected (Bun's removed-symbol
  classification and the directory-output hashing-error assertion).
- **Style:** two-space, single-quote, no-semicolon code, and no new
  dependencies.
- **Safety:** never run reviews against, or post to, real PRs.

## Open questions

- Should code reviews also move to 0.8 (with `purpose: 'codeReview'`) now? This
  spec keeps them at 0.7 so their output is byte-identical.
- Should `--qa` override execute or hand-off that are off in settings, or
  refuse? This spec overrides them, because the flag asks for exactly those
  stages.
- Should the GitHub check be refused too? This spec keeps a neutral, separately
  named check as the one sharable QA surface besides `--post`.

## Implementation status

- Implemented as specified, with these deviations:
  - The skip list is explain, audit and nearby. Second-explain and lenses are
    Ultra-only opt-in stages, never created for a testing run.
  - The spec's adapter refusal text is now
    `reviewkit export: --<format> carries code findings; a QA review has none. Use render, closeout or --github-check.`
  - A testing review records no `scope`. Run checks skip scope and drift for it.
  - `run start` refuses a run of the other kind at the same head, `--join`
    included. A QA run's confirmation line offers no Lite estimate, and the
    review skill says a QA confirmation is accept or cancel only.
  - Tests now cover, through `stageStep`, retention, finding stats and the
    no-target refusal.
  - The testing prose check also rejects plan IDs and trimmed file names in
    `summary`, `header` and `notes`.
  - `usageHistory` takes the predicate in its newest-run subquery only. The
    same predicate on the outer query was redundant, and no test could tell
    them apart.
  - Review fixes: a testing run's report leaves no reviewed-head receipt
    (`completeReview`). Retention ranks code reviews and testing runs apart,
    so the newest of each is protected. The Running the app check runs before
    the target is inferred. Finding stats leave testing runs out.
- Each history call site was mutated on its own. Each mutation fails exactly
  one named test.
- Code-review stage specs for every level, host and stage are byte-identical
  to the previous commit, compared with a throwaway checkout. The v0.7
  fixtures still render byte-for-byte.
- `pnpm test`: 983 passed, 4 skipped, the 2 known baseline failures, and one
  intermittent failure in untouched code (cleanup's housekeeping-interval
  timing test, which fails about 1 run in 3 on its own).
  `pnpm typecheck`, `pnpm build` and `git diff --check` pass.
