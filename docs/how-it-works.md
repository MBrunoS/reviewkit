# How It Works

What a review does, stage by stage, and the rules that decide what becomes a finding.

## The idea

A PR's tests are written by its author and test what the author thought of. A reviewer who reads them first tends to miss the same cases. ReviewKit splits the question in two:

1. **What should be tested?** A planner answers from the PR's stated intent and its source diff, **without ever reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan. The [revert check](revert-check.md) proves each test depends on the change by running it again with the change taken away.

Other stages describe what the diff does from the code alone and check the PR's claims against it, account for removed behaviour, prove pre-existing bugs nearby, and, at Standard, probe untested cases against a running copy of the app. Everything lands in one short report; the reviewer decides. [QA mode](running-the-app.md#qa-mode) keeps the blind plan, the probes and the checklist, and drops the code review.

## The draft and the finish

`reviewkit run start` sets a review up and `reviewkit run drive` runs it with your own Claude Code or Codex (the TUI does both). That writes a **draft** `report.md` and `review.json`, running the PR's code on the way once you allow it ([Safety](running-the-app.md#safety)). After the report, ReviewKit records the hand-off done itself: the manual checks are your checklist.

**Finishing** (`f` on a run's screen, or `reviewkit run finish <run>`) writes the final report and records finding statuses and usage. A draft left alone for `retention.unfinishedDays` is finished by the next start or `reviewkit cleanup`. Manual checks, issue drafts and posting stay available afterwards. A run keeps its files in `.review/pr-<N>/runs/<seq>/`.

## Review depth

`reviewkit run start` counts **change regions** in a zero-context, whitespace-insensitive diff:

- Hunks in the same file at most 10 lines apart are one region.
- A region with more than 40 non-trivial changed lines counts once per 40.
- Each file counts at most 4 regions.
- A file changed without a hunk (a pure rename, a binary file) is one region; a mechanical rename is one change.

A non-trivial line is a changed line in source, tests or docs that isn't blank or only a comment. Routing then picks a level:

- **Deep:** a risk path, or breadth: at least 16 changes in more than one file or workspace unit.
- **Lite:** up to 3 changes and at most 60 non-trivial changed lines, in at most one workspace unit, with no risk or shared path.
- **Standard:** everything else.

Override with `--lite`, `--standard` or `--deep`. The routing reason names the signals, for example ``2 change regions in 1 file, 14 non-trivial lines``.

**Built-in risk paths** (a path segment or file-name part): auth, OAuth, authz, permissions, tenancy, migrations, payments; database and ORM schemas (Prisma, Drizzle, Alembic, Flyway, Liquibase, `schema.rb`, `structure.sql`, SQL schema files, a code file named `schema`); API contracts (`.proto`, GraphQL schemas, OpenAPI and Swagger specs). `schema` inside a longer name (`user.schema.ts`) is not one. Add patterns under `## Risk paths` in `.reviewkit/project.md` ([Configuration](configuration.md#project-notes-projectmd)).

**Shared code** (workspace packages another package depends on, and `shared`, `common`, `lib`, `utils` at a root) needs at least Standard; add or remove paths under `## Shared paths` and `## Not shared`.

**Mechanical renames.** An identifier the diff consistently renames counts once, and risk paths apply only to files with other hunks. A rename that crosses a boundary (an export, a string or key, a data or config file, an env var) counts hunk by hunk.

| Level | What runs |
| --- | --- |
| **Lite** | One pass over the scripted context. No plan, explain, audit, revert check, nearby, execute or hand-off. Same categories and proof rule; the header says what was left out and suggests `--standard` when signals look risky |
| **Standard** | Blind plan (at most 10 cases, High first), audit with the revert check, a targeted explain (what the diff does, then removed behaviour, claims, flagged signals, dependent packages), execute for an untested high-risk case when the app can run, and the report. Wider risks go under `## Needs Deep` instead of being chased. The verifier checks only demoted Blockers |
| **Deep** | Standard's analysis with a per-hunk explain by the stronger explainer, a nearby-bug search, and verification of every code-backed Should fix. No execute in v1 |

Every level writes `report.md` and a valid `review.json`, and finishes the same way. Before starting, the TUI shows the estimated input tokens against your usual review at that level.

**Incremental reviews.** Reviewing a PR again after new commits reviews from the last completed head, routes on the new commits alone, and carries forward findings the new commits don't touch. It falls back to a full review when the previous head isn't an ancestor or the merge base changed. `--full`, or a level flag at an already-reviewed head, reviews everything.

## The flow

At Standard, `run drive` starts one agent session per stage (explain and plan share one), in the order the CLI releases them. Deep runs plan, explain, audit, nearby and the report in one session, with explain and nearby in subagents. The revert check is a script, not an agent: it runs beside explain and plan at Standard, and before the session at Deep.

```
         ┌─ revert check (run by ReviewKit) ──────────┐
explain ── plan ── audit ── execute? ─────────────────┴── report ── hand-off (recorded)
```

Sessions are limited. On Claude a `PreToolUse` hook (`reviewkit headless-guard`) refuses any Bash call that could write a file or chain commands; on Codex the `workspace-write` sandbox does. Execute's session has neither: it runs the app ([Running the app](running-the-app.md)). The plan stays blind by ordering: the PR's tests are first opened by the audit.

| Stage | Question it answers | Writes |
| --- | --- | --- |
| Start (`run start`, a script) | What changed, and what does the PR claim? | `intent.md`, `files.md`, `source.diff`, `tests.diff`, `signals.md`, `callers.md`, `comments.md` |
| Plan | What should be tested? | `plan.md` |
| Explain | What does the diff do, from the code alone? What did it remove, and do the PR's claims hold? | `explain.md` |
| Nearby | Which bugs near the change predate it, and are they filed? | `nearby.md`, `issues/*.md` |
| Audit | Do the PR's tests cover the plan, and fail without the change? | `audit.md` |
| Execute | For high-risk cases no test proves, what does the real app answer? | `execute.md`, `probes/` |
| Report | Which findings should the reviewer act on? | `report.md`, `review.json` |

`reviewkit work` skips execute at Standard unless the audit lists an untested high-risk case, and nearby at Deep when no stage reported a lead. Settings turn optional stages and subagents off ([Configuration](configuration.md)); the report header lists every skipped stage and why.

## Rules that shape the findings

- **The planner never reads the PR's tests.** Otherwise the plan repeats what the author thought of.
- **Test our code, not the libraries'.** The plan tests our configuration, wrappers and handling of results and errors, never what a framework does on its own.
- **Removed behaviour gets the same scrutiny as added.** The explainer follows a removed call into its helper, lists each effect, and says what replaces it: Replaced, Fewer situations, Dropped on purpose, Dropped and not explained, or Mechanical.
- **The explainer describes the diff before reading the intent.** An effect the intent doesn't mention is "not explained"; a claim the code doesn't support is a claims finding. `reviewkit check trace` checks the order.
- **High-risk cases are planned under broken conditions too:** screen closed, connection down, a second session, stale data, a lesser role, a background job.
- **A gap is a finding, not a manual check.** "Check manually" holds only what a person must observe (a screen, a device, staging).
- **An untested high-risk case is a Should fix; a partly tested one is a Test improvement.** No test, a test at the wrong level, or one that still passes with the change reverted asks before approving.
- **A Blocker needs proof:** a failing scenario at `path:line`, a test result or a probe. A suspicion is a Should fix worded "verify X".
- **Pre-existing bugs are kept apart.** A bug found nearby needs proof it existed at the merge base. It becomes a Follow-up with an issue draft, at most three per PR, and never counts against the author.

**Verification.** Before rendering, the report stage sends code-backed Should fix claims (at Standard, only Blockers demoted for want of proof) to a different model than produced them, with the cited lines. A confirmation keeps the finding; a refutation moves it to **Also noted** as disputed and out of the verdict. `stages.verifyFindings` turns it off.

**Models.** Plan, audit, execute and the report use the host's model. Explain uses it at Standard and a stronger one at Deep (Opus; `gpt-6.1-sol` on Codex); nearby and verification use a small one (Haiku; `gpt-6-luna`). Change them in [your settings](configuration.md#your-settings).
