# How It Works

What a review does, stage by stage, and the rules that decide what becomes a finding.

## The idea

A PR's tests are written by its author and test what the author thought of. A reviewer who reads them first tends to miss the same cases.

ReviewKit splits the question in two:
1. **What should be tested?** A planner answers from the PR's stated intent and its source diff, **without ever reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan. The [revert check](revert-check.md) proves each test depends on the change by running it again with the change taken away.

Other stages describe what the diff does from the code alone and check the PR's claims against it, account for removed behaviour, prove pre-existing bugs nearby, and, when the project says how to run the app, probe untested cases against a running copy. Everything lands in one short report; the reviewer decides.

[QA mode](testing-a-change.md) keeps only what a tester needs: the blind plan, probes against the app, and the hand-off checklist.

## The draft and the finish

- **Phase A** (`reviewkit review <N> --headless`, which the review skill starts for you) runs the stages and writes a draft `report.md` and `review.json`. It runs no PR code: no tests, no app, no hand-off. See [Getting Started](getting-started.md#run-a-review-without-a-session).
- **Finishing** writes the final report, records finding statuses and usage, and ends the run. Read the draft, then run `reviewkit run finish <run>` or press F in `reviewkit`. An unfinished draft is finished after `retention.unfinishedDays` by the next start or `reviewkit cleanup`. Manual checks, issue drafts and posting stay available on the finished run (`reviewkit manual`, `issue`, `post`).

A run keeps everything in `.review/pr-<N>/runs/<seq>/`.

A commit, range or uncommitted work starts from the [TUI's start wizard](tui.md#starting-a-review) or the command line: `reviewkit run start --commit <rev>` (or `--range`, `--uncommitted`), then `reviewkit run drive <run>` runs it to its report with your own Claude Code or Codex. The hand-off and QA mode don't run in such a session yet ([#161](https://github.com/MBrunoS/reviewkit/issues/161)).

## Review depth and budget

`reviewkit run start` counts **change regions** in a zero-context, whitespace-insensitive diff:

- Hunks in the same file at most 10 lines apart are one region.
- A region with more than 40 non-trivial changed lines counts once per 40.
- Each file counts at most 4 regions.
- A file changed without a hunk (a pure rename, a binary file) is one region; a mechanical rename is one change (below).

A non-trivial line is a changed line in source, tests or docs that isn't blank or only a comment. Lint and type-check directives (`// @ts-ignore`, `# noqa`) count as non-trivial.

Routing then picks a level:

- **Deep:** a risk path, or breadth: at least 16 changes in more than one file or workspace unit.
- **Lite:** up to 3 changes and at most 60 non-trivial changed lines, in at most one workspace unit, with no risk or shared path.
- **Standard:** everything else, including a rewrite of one file or one large new file.
- **Ultra:** never selected automatically.

The routing reason names the signals, for example ``2 change regions in 1 file, 14 non-trivial lines``. Workspace units ignore tests, docs, generated and excluded files; edits outside a workspace's packages count as a separate root unit.

Override with `--lite`, `--standard`, `--deep` or `--ultra` (at most one); the run records the override.

**Built-in risk paths** (a path segment or file-name part):

- auth, OAuth, authn, authz, authentication, authorization, permissions, tenancy, migrations, payments (`src/authz/policy.ts`, not `author.ts`);
- database and ORM schemas: Prisma, Drizzle, Alembic, Flyway and Liquibase directories, `.prisma`, `schema.rb`, `structure.sql`, SQL schema files, a `schema` file or directory under `db` or `database`;
- a code file named exactly `schema` or in a `schema/` directory (including frontend zod or yup form schemas);
- API contracts: `.proto`, GraphQL schemas (not client query files), OpenAPI and Swagger specs.

`schema` inside a longer file name (`user.schema.ts`, `spec/review.schema.json`) is not a risk path. Add patterns under `## Risk paths` in `.reviewkit/project.md` ([Configuration](configuration.md#project-notes-projectmd)). A built-in risk path can't be opted out per path; use `--standard` or `--lite` for that run.

**Shared code** needs at least Standard: workspace packages another package depends on, and `shared`, `common`, `lib`, `utils` or `util` at the repository or package root. Add paths under `## Shared paths`, suppress directory matches under `## Not shared`. Standard's explainer gets the changed shared paths and their dependents.

**Mechanical renames.** An identifier the diff consistently renames counts once, and risk paths apply only to files with other hunks. A rename that crosses a boundary (an export, a string or key, a data or config file, an env var) counts hunk by hunk. `run start` writes `mechanical.md`, and the report gets a **Mechanical changes** section ([The report](the-report.md)).

| Level | What runs |
| --- | --- |
| **Lite** | One pass in the host agent (`review-lite`) over the scripted context. No plan, explain, audit, revert check, verification, nearby, execute or hand-off. Same categories and proof rule; the header says what was left out and suggests `--standard` when signals look risky |
| **Standard** | Blind plan (at most 10 cases, High first), audit with the revert check, the claims check, and the report. Explain is **targeted** and inline: what the diff does, then removed behaviour, claims, flagged signals and dependent packages. No nearby. Execute only for an untested high-risk case when the app can run. The verifier checks only demoted Blockers. Stages write wider risks under `## Needs Deep` instead of chasing them ([Budgets](budgets.md)) |
| **Deep** | The full workflow: per-hunk explain with the stronger explainer, nearby search, execute for every untested high-risk case the settings allow, and verification of every code-backed Should fix. Explain and nearby run in subagents |
| **Ultra** | Deep's workflow with its own budget and history, an estimate and confirmation first, and switchable [Ultra additions](configuration.md#your-settings). When a risk path selects Deep, `run start` mentions Ultra |

Every level writes `report.md` and a valid `review.json` (`level`, and `coverage.skipped` for stages not run), and finishes the same way.

**Estimate.** Before starting, the coordinator shows the estimated input tokens against your usual review at that level. It always asks for confirmation at Ultra; at other levels only when the review looks unusual (twice your usual, or a diff of 200 KB or more before any history exists). How the estimate is built: [Compare review runs](review-comparison.md#estimate-against-actual).

**Incremental reviews.** Reviewing a PR again after new commits is incremental: it reviews from the last completed head and updates the saved findings, carrying forward those the new commits don't touch. It routes on the new commits alone. It falls back to a full review when the previous head isn't an ancestor or the merge base changed. With no new commits nothing starts, and the CLI says where the fixes are (local commits to review with `--range`, or uncommitted changes for `--uncommitted`). `--full`, or a level flag at an already-reviewed head, reviews the whole PR again. Headless reviews and `watch` build only on reviews a person finished.

To measure a routing or model change, save `reviewkit status <run> --verbose --json` per run and [compare](review-comparison.md).

## The flow

Deep and Ultra:

```
context ─┬─ revert check (background) ──────────────┐
         ├─ plan ─────────────────── audit ── execute ┬── report ── hand-off?
         └─ explain (subagent) ── nearby (subagent) ──┘
```

Standard:

```
context ─┬─ revert check (background) ─────────────────┐
         └─ explain ── plan ── audit ── execute? ──────┴── report ── hand-off?
```

- **Main session:** context, plan, audit, execute, the report and the hand-off share the coordinator's session, so the diff and code are read once. Standard runs explain there too, before plan.
- **Background subagents (Deep and Ultra):** explain and nearby, each on its own model. The coordinator waits for them only before the report, without polling.
- **Inline fallback:** with `subagents: false`, on headless Codex, or on a host that can't spawn one, explain and nearby run inline. The stage records why (`--inline-reason`), and status, the report header and `reviewkit check trace` show it.
- **Headless Standard and Lite** start a fresh agent session per stage, in the order `work` claims them; explain and plan share one. Deep and Ultra stay one session. On Claude a `PreToolUse` hook (`reviewkit headless-guard`) refuses any Bash call that could write a file or run a second command; on Codex the `workspace-write` sandbox and `REVIEWKIT_HEADLESS_STAGE` limit what each session can do.
- **The plan stays blind by ordering:** the PR's tests are first opened by the audit.

`reviewkit work` skips execute at Standard unless the audit lists an untested high-risk case, and nearby at Deep when no stage reported a lead. Settings also turn optional stages and subagents on or off ([Configuration](configuration.md)). The report header lists every skipped stage and why.

## What each stage does

| Stage | Question it answers | Reads | Writes |
| --- | --- | --- | --- |
| Start the run (`reviewkit run start`) | What changed, and what does the PR claim? | the PR, linked issues, review comments, the diff | `intent.md`, `files.md`, `source.diff`, `tests.diff`, `signals.md`, `callers.md`, `comments.md`, `meta.json` |
| Plan (`review-plan`) | What should be tested? | intent, source diff, signals, non-test source | `plan.md` |
| Explain (`review-explain`) | What does the diff do, from the code alone? Then: what did it remove, and do the PR's claims hold? | source diff, signals, callers, source at head and base; then intent | `explain.md` |
| Second explain (optional, Ultra) | What does a separate model see in the same change? | pinned source context | `second-explain.md` |
| Nearby (`review-nearby`) | Which bugs near the change predate it, and are they filed? | leads from plan and explain, source at the merge base, GitHub issues | `nearby.md`, `issues/*.md` |
| Audit (`review-audit`) | Do the PR's tests cover the plan, and fail without the change? | plan, `tests.diff`, the revert check | `audit.md` |
| Execute (`review-execute`) | For high-risk cases no test proves, what does the real API answer? | audit | `execute.md`, `probes/` |
| Lenses (optional, Ultra) | Do the enabled security, data or migration checks find a gap? | pinned source and review context | `lenses.md` |
| Report (`review-report`) | Which findings should the reviewer act on? | stage results, cited code, review threads, the project's non-findings | `report.md`, `review.json` |
| Hand-off (`review-handoff`) | What can only a person check, and how? | draft report, audit, execute | `checklist.md` |

- **Starting the run** is a script. The planner gets `source.diff`; `tests.diff` is kept for the auditor. Generated and excluded files (`exclude`, `--exclude`) are left out of both ([Path kinds](configuration.md#path-kinds)).
- **`signals.md`** lists new and removed env vars, removed exports and routes, removed behaviour, and hits from the project's rules. **`callers.md`** lists caller candidates for changed symbols.
- **Execute** needs a `## Running the app` section in the project's notes ([Running the app](running-the-app.md)).

Start a review with `/reviewkit:review <N>` (Claude Code plugin), `/review <N>` (manual Claude Code install), `$review <N>` (Codex), or `reviewkit review <N> --headless` in a terminal.

## Rules that shape the findings

- **The planner never reads the PR's tests.** Otherwise the plan repeats what the author thought of.
- **Test our code, not the libraries'.** The plan tests our configuration, wrappers and handling of results and errors, never what a framework or SDK does on its own.
- **Removed behaviour gets the same scrutiny as added behaviour.** The explainer compares effects, not calls: it follows a removed call into its helper, lists each effect, and says what replaces it. Each gets a verdict: Replaced, Fewer situations, Dropped on purpose, Dropped and not explained, or Mechanical.
- **The explainer describes the diff before reading the intent.** It writes "What the diff does" from the code alone, then compares with `intent.md`. An effect the intent doesn't mention is "not explained"; a claim the code doesn't support is a claims finding. `reviewkit check trace` checks the order (`blind-paraphrase`).
- **High-risk cases are planned under broken conditions too:** screen closed, connection down, a second session, stale data, a lesser role, a background job.
- **The PR's claims are checked against the diff:** a schema change without a backfill, a new env var, a route without its siblings' permission check, a send without the project's gate, an unnamed caller.
- **A gap is a finding, not a manual check.** "Check manually" holds only what a person must observe (a screen, a device, staging). If code or a test shows something isn't handled, it's a Should fix or a Blocker.
- **A Blocker needs proof:** a failing scenario at `path:line`, a test result or a probe. A suspicion is a Should fix worded "verify X".
- **Pre-existing bugs are kept apart.** A bug found nearby needs proof it existed at the merge base. It becomes a Follow-up with an issue draft, at most three per PR, and never counts against the author.

## Models and parallelism

| Stage | Claude | Codex | Why |
| --- | --- | --- | --- |
| Coordinator: context, plan, audit, execute, report, hand-off | your session's model | your session's model | one context, read once |
| Explain | your session's model, inline (Standard); Opus (Deep) | your session's model, inline (Standard); `gpt-6.1-sol`, medium effort (Deep) | the slowest and subtlest stage |
| Nearby (Deep and Ultra) | Haiku | `gpt-6-luna`, low effort | lookups at the merge base and `gh` searches |
| Finding verification | Haiku by default | `gpt-6-luna` by default, low effort | one batch of unproven claims and their cited code |

The installer lets you pick other models or turn off subagents.

**Finding verification.** Before rendering, the coordinator sends code-backed Should fix claims, including Blockers demoted for want of proof, to a model different from their source (at Standard, only the demoted Blockers). Each claim goes with its cited lines at the reviewed commit. A confirmation keeps the finding; a refutation moves it to **Also noted** as disputed and out of the verdict; no decision leaves it in place. `stages.verifyFindings` turns the pass off.
