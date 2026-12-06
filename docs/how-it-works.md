# How It Works

> **Audience:** anyone who wants to know what a review does before trusting its report, or before changing a stage. It explains the idea, the flow, each stage, and the rules that decide what becomes a finding.

## The idea

A PR's own tests are written by the person who wrote the change. They test what the author thought of. A reviewer who reads those tests first starts thinking the same way, and misses the same cases.

ReviewKit splits the question in two:
1. **What should be tested?** A planner answers this from the PR's stated intent and its source diff, **without ever reading the PR's tests**.
2. **Is it tested?** An auditor maps the PR's tests to that plan. The **revert check** then proves each test actually depends on the change: it runs the tests again with the change taken away (`revert-check.md`).

Around that core, other stages:
- describe what the diff does from the code alone, then explain it against the PR's intent and check the PR's claims;
- account for behaviour the PR removed;
- prove pre-existing bugs found nearby;
- when the project's notes say how to run the app, probe untested cases against a running copy of it.

Everything lands in one short report for the reviewer, who decides.

[QA mode](testing-a-change.md) keeps only the parts a tester needs: the blind plan, the probes against the running app, and the hand-off checklist, with no code review.

## The draft and the finish

**Phase A** (`reviewkit review <N> --headless`, which the review skill starts for you) runs the selected stages and writes a draft `report.md` and `review.json`. It lists what only a person can check, but runs no PR code: no tests, no app, no hand-off.

**Finishing** writes the final report, records the finding statuses and the usage, and ends the run. No agent session coordinates it any more (#158): you read the draft, then `reviewkit run finish <run>`, or F in `reviewkit`, finishes it; a week later (`retention.unfinishedDays`) the next start or `reviewkit cleanup` does. Manual checks, issue drafts and a post stay your tasks on the finished run (`reviewkit manual`, `issue`, `post`).

Everything a run needs is on disk in its folder, `.review/pr-<N>/runs/<seq>/`, and the run's record says where it stands.

A commit, a range or uncommitted work runs from the TUI's start wizard ([#161](https://github.com/MBrunoS/reviewkit/issues/161), [The TUI](tui.md#starting-a-review)), or from the command line: `reviewkit run start --commit <rev>` (or `--range`, `--uncommitted`) sets the run up, and `reviewkit run drive <run>` runs it to its report with your own Claude Code or Codex. The wizard runs those two commands. The hand-off and QA mode don't run yet: a launched session runs no PR code.

## Review depth and budget

`reviewkit run start` counts distinct changes as **change regions** in a zero-context diff that ignores whitespace. Hunks in the same file at most 10 lines apart are one region. A region with more than 40 non-trivial changed lines counts once per 40, so a dense rewrite merged into one region still counts as several. Each file counts at most 4 regions, so many edits in one file aren't counted as breadth. A file changed without a hunk, such as a pure rename or a binary file, is one region, and a mechanical rename is one change (below). Routing then decides on named signals:

- **Deep:** a risk path, or breadth: at least 16 changes in more than one file or workspace unit, with at least one non-trivial changed line. With the per-file cap, 16 changes take at least 4 files.
- **Lite:** up to 3 changes and at most 60 non-trivial changed lines (about 30 lines edited in place), in at most one workspace unit, with no risk or shared path.
- **Standard:** everything else. A rewrite of one whole file, or one new file of a few hundred lines, routes here.

A non-trivial line is a changed line, in source, tests or docs, that isn't blank or only a comment: `// …`, `# …`, `-- …`, a `/* … */` or `<!-- … -->` with nothing after it, and the lines of a block comment the diff opens. A line with code after a comment, a ` * ` line outside a block comment the diff shows (except a bare `*` or a JSDoc `* @tag`), preprocessor lines such as `# ifdef`, and lint and type-check directives such as `// @ts-ignore` or `# noqa` count as non-trivial. The routing reason names the signals: ``2 change regions in 1 file, 14 non-trivial lines``, with the per-file cap, ``(more than 60 for Lite)``, the risk path, workspace units, shared path or mechanical rename when they apply. In a workspace, edits outside its packages count toward a separate root unit. The unit count ignores tests, docs, generated and excluded files, and paths changed only by a proven non-boundary rename. Ultra is never selected automatically.

Built-in risk paths:

- auth, OAuth (`oauth`, `oauth2`), authn, authz, authentication, authorization, permissions, tenancy, migrations and payments, as a path segment or file name part (`src/oauth/callback.ts`, `src/authz/policy.ts`; not `author.ts` or `authoring.md`);
- database and ORM schemas: Prisma, Drizzle, Alembic, Flyway and Liquibase directories, `.prisma` files, `schema.rb`, `structure.sql`, SQL files named `schema` or under a `schema/` directory, and a `schema` file or directory under a `db` or `database` directory;
- a code file named exactly `schema` (`src/lib/schema.ts`, `models/schema.py`) or in a `schema/` directory (`src/schema/index.ts`), whatever directory it is in. That includes a frontend `src/schema/` directory of zod or yup form schemas;
- API contracts: `.proto` files; GraphQL schemas (`schema.graphql`, `user.schema.gql`, `.graphql` files under a `schema/` directory, `.graphqls` files), but not client query files such as `src/queries/getUser.graphql`; and OpenAPI and Swagger spec files (`.yaml`, `.yml` or `.json` named `openapi` or `swagger`, or under an `openapi/` or `swagger/` directory), but not their UI assets or guides.

The word `schema` inside a longer file name is not a risk path: a client form validation schema such as `vehicle-form-schema.ts` or `user.schema.ts`, or a JSON schema file such as `spec/review.schema.json`, routes on its size like any other file. So does a JSON or YAML file under a `schema/` directory. Projects add patterns under `## Risk paths` in `.reviewkit/project.md`, for example `` `(?:^|/)[^/]*schema[^/]*$` `` to route every schema file Deep again. There is no per-path opt-out for a built-in risk path: `## Not shared` applies only to shared paths. A change that a built-in risk path sends to Deep without needing it, such as an edit to a frontend `src/schema/` form schema, takes `--standard` or `--lite`, and the run records that as an override.

A change to shared code also needs at least Standard. ReviewKit detects packages that another workspace package lists in `dependencies` or `devDependencies`, and the directories `shared`, `common`, `lib`, `utils` and `util` at the repository root or a workspace package root. The same path exclusions apply as for workspace units. Projects can add paths under `## Shared paths` and suppress built-in directory matches under `## Not shared`. Standard's explainer receives the changed shared paths and known dependent packages so it can describe who the change affects. Use `--lite` to override automatic routing.

A rename inside files counts once, wherever it appears. `run start` looks for identifiers that the diff replaces with another name, and keeps one consistent map: a name renamed two ways, two names merged into one, keywords and literals (`true → false`) are left out. The new name must not exist at the base, so pointing uses at another existing name (`max → min`) is not a rename. The old name must be declared in one of the rename's own removed lines: after a keyword such as `function`, `class`, `def` or `const`, as a method definition, or as a key, field or assignment (`name:`, `name =`). So `Math.floor → Math.ceil` across many files, or callers moved to a function the change adds, is not a rename. Names that appear only in prose files (Markdown, text) need no declaration. A hunk is part of a rename only when applying the map to its base lines gives exactly its head lines, whitespace aside. A hunk the map explains only partly counts on its own. A rename needs two such hunks. Risk paths then apply only to files with a hunk outside a rename. The reason names the rename: ``mechanical rename `fooBar → fooBaz` in 186 places; 2 other locations``.

A rename that crosses a boundary is counted as before, hunk by hunk, and risk paths apply to it. It crosses one when an old name is on an exported or public line, in a string or quoted key, in a data or config file (JSON, YAML, TOML, SQL, GraphQL, `.env` and similar), or looks like an env var. Callers or stored data that the diff doesn't show may still use the old name.

When the diff has a rename, `run start` writes `mechanical.md`: each rename with its counts and files, the hunks that are not part of a rename, renames that cross a boundary, and old names still at the head (whole-word matches outside generated and excluded files). Explain, audit, the report and Lite read it. They review the other hunks in full, check the old names left over, and treat a boundary-crossing rename as something to verify. The report gets a **Mechanical changes** section ([The report](the-report.md)).

Each level does different work:

| Level | What runs | Selected automatically |
| --- | --- | --- |
| **Lite** | One pass in the host agent (`review-lite`). `run start` still builds the scripted context (intent, `source.diff`, `tests.diff`, `signals.md`). Plan, explain, audit, the revert check, verification, nearby, execute and hand-off don't run. Findings use the same categories and proof rule, and the report header says what Lite left out. When the signals look risky, the report suggests `--standard` | Up to 3 change regions and 60 non-trivial lines, at most one workspace unit, no risk or shared path |
| **Standard** | The core: blind plan, audit with the revert check, the claims check against `signals.md`, and the report. Explain is **targeted**: it describes what the diff does, then analyzes only removed behaviour, the PR's claims and what `signals.md` flags, and the impact on dependent workspace packages, without a per-hunk change map. Nearby doesn't run. Execute runs only when the audit leaves an untested high-risk case and the project says how to run the app. The verifier checks only Blockers demoted for want of proof. The report header says what Standard left out and suggests `--deep` when the run turns up a reason. Explain runs inline on the session's model, claimed before plan. Each stage follows Standard's investigation and output limits and writes a wider risk under `## Needs Deep` instead of chasing it ([Budgets](budgets.md)). The plan lists at most 10 cases, High first | Everything else |
| **Deep** | The full workflow: per-hunk explanation with the stronger explainer (Opus on Claude, GPT-6.1 Sol on Codex), nearby search, execute for every untested high-risk case where settings and project support allow, and verification of every code-backed Should fix claim. Explain and nearby always run in subagents | A risk path, or 16 or more change regions across files |
| **Ultra** | Deep's workflow with its own budget and history, an estimate and confirmation before work starts, and independently switchable [Ultra additions](configuration.md#your-settings) | Never. When a risk path selects Deep, `run start` says Ultra exists, without asking |

Use `--lite`, `--standard`, `--deep` or `--ultra` to override the route; pass at most one. `--quick` is a deprecated alias for `--lite` for one release and prints a note saying so. Runs started at Quick before Lite stay in the history as Quick: they never train Lite's estimates, and `reviewkit compare` shows each run's level.

A Lite review still writes `report.md` and a spec-valid `review.json`, whose `level` is `lite` and whose `coverage.skipped` lists the stages it didn't run, so `compare`, stats and the review history treat it like any other run. Closeout (`finish`) runs as usual. An incremental review routes on the new commits alone, so a small follow-up often runs at Lite. It still revalidates the earlier review's open findings and carries forward the ones the new commits don't touch. Before starting, the coordinator shows the estimated input tokens, how that compares with your usual review at the same level, and whether the PR is big. It always asks for confirmation on Ultra. At other levels it asks when a review looks unusual: twice your usual at that level, or, before any review here has been measured, a diff of 200 KB or more. The estimate adds up the stages this run will do. Each stage comes from past finished reviews here at the same level and scope that did that stage, scaled by diff size. Full and incremental reviews are never mixed, and explain and nearby are compared only with runs that ran them the same way (inline or in a background subagent). The estimate shows uncached input, cache writes, cache reads and output, and how many past reviews each stage rests on. A stage with one sample is marked provisional. When a stage this run will do has no comparable history, the output names it, and the total falls back to the whole-review model: past same-level totals scaled by diff size, or a rough formula when there are none. See [Compare review runs](review-comparison.md) for the optional API-equivalent amount and for comparing an estimate with what the run used.

Reviewing a PR again after new commits land is incremental by default: it reviews from the last completed head and updates the findings in the saved report. It falls back to a full review when the previous head isn't an ancestor or the merge base changed. If there are no new commits, nothing starts: the CLI names the earlier report and says where the fixes are, as local commits to push or review with `--range`, or as uncommitted changes to review with `--uncommitted`. `--full` reviews the whole PR again, and so does a level flag at a head that was already reviewed. Headless reviews and `watch` also build only on reviews a person finished. Their explicit `--ultra` flag selects Ultra’s budget and Deep workflow for the noninteractive run, with test execution disabled in Phase A. `--since-last`, the flag this used to need, is still accepted and changes nothing.

To measure the impact, save `reviewkit status <run> --verbose --json` after each run. Compare the same PR and head under Lite and Standard and check the findings for missed coverage. For model changes, hold the level constant and compare the explain row and total input. For a fresh-session finish, compare the finish row and cache-read share. For incremental runs, compare the same new head incrementally and with `--full`.

Usage collection links a Codex background shell's polled output back to its launch command, so a delayed run ID can still identify the exact review. Stage markers also accept shell separators such as `;` and `&&`. If no attributable records remain, `status --verbose` exits with a diagnostic; `--json` includes the collection gaps. Run `reviewkit status <run> --verbose --record` to save recovered counts from surviving logs.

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

- **One layout per level (decided 2026-11-19, #86).** Lite is one pass. Standard runs explain inline in the coordinator's session, claimed before plan. Deep and Ultra run explain and nearby in background subagents, whatever the diff's size (the 64 KB inline rule is gone). Pilot runs of one PR at Standard had Claude and Codex doing very different amounts of work, partly because headless Codex ran everything in one session anyway; one layout per level keeps the hosts comparable.
- **When the layout can't be followed.** The `subagents: false` setting and headless Codex (`codex exec` can't spawn agents: `multi_agent` is deprecated and `multi_agent_v2` is off) put explain and nearby inline. The spec then says `inline` and gives the reason in `execution.reason`. A host that gets a `subagent` spec and can't spawn one runs the stage inline and submits it with `--inline-reason "<why>"`. Status and the report's header show the reason, and `reviewkit check trace` still flags the stage.
- **Main session:** context, plan, audit, execute, the report and the hand-off run in the coordinator's own session. They read mostly the same diff and code, so one warm context reads it once.
- **Headless Standard and Lite: one session per stage (#91).** In one session, context grew with every stage and the report re-read all of it on every call (~104k per call on a measured Claude run). The launcher starts a fresh agent session for each stage instead, in the order `work` claims them. Each session reads its stage's skill, its inputs and what earlier stages wrote. At Standard, explain and plan share one session: plan works from what explain loaded, and apart, measured plan sessions read it all again (plan rose from ~100k to 350–430k input tokens on both hosts). Audit and report each get a fresh session. Every session gets the same allowlist, sandbox and environment. A Claude allowlist rule such as `Bash(<cli> submit *)` would also match a redirect or a second command after it, so a `PreToolUse` hook (`reviewkit headless-guard`) checks every Bash call against an allow-list. A call runs only when it parses in full as one command or a pipe of them: plain words, quotes, escapes, input redirects, heredocs, descriptor copies (`2>&1`) and output to `/dev/null`. Each program must be one that only reads or prints (`printf`, `cat`, `head`, `grep`, `jq` and a few more), git as `show`, `cat-file`, `grep`, `ls-tree` or `diff` without `--output` or `-O` and their abbreviations, or the launcher's own CLI without `--out` (`render` and `export` write a file with it). Anything the parser doesn't know is refused. That covers comments, `$`, `$'…'`, `${…}`, backticks, `;`, `&&`, `&`, subshells and zsh's `=(…)`, so no unknown shell feature can hide part of the line from the guard. Stages still record findings and evidence with `printf … | <cli> … --json`. The hook fails closed (#105). Codex has no such hook. Its `workspace-write` sandbox lets a session write only to the workspace, the database folder and the temporary folders. `work`, `submit` and `stage begin` refuse any stage not named in it (`REVIEWKIT_HEADLESS_STAGE`, a comma-separated list), and `submit` claims only the session's next named stage. Deep and Ultra stay one session, because their background subagents run beside the coordinator.
- **Background subagents (Deep and Ultra):** explain and nearby run here, each on its own model. Nothing on the main path needs them before the report.
- **The plan stays blind by ordering.** It comes first in the main session, and the PR's tests are first opened by the audit.
- **No polling.** The coordinator learns that a subagent finished from the runtime. It checks only at stage boundaries, and waits for both subagents just before the report.

At Standard, nearby doesn't run, and execute runs only when the audit's "Untested high-risk cases" lists one: `reviewkit work` skips it otherwise, with that reason. At Deep and Ultra, `reviewkit work` skips nearby with the reason "no nearby leads" when the plan's "Noticed nearby", the explanation's "Nearby leads" and the probes' "Nearby leads" (or a skipped execute) all say none, so no agent turn is spent writing that one line. A missing output or section counts as a lead, and a skipped execute's `execute.md`, if it wrote one, still counts. Which optional stages run, and whether subagents are used, also comes from your settings (`configuration.md`). The report's header lists every stage that was skipped, and why.

## What each stage does

| Stage | Question it answers | Reads | Writes |
| --- | --- | --- | --- |
| Start the run (`reviewkit run start`) | What changed, and what does the PR claim? | the PR, linked issues, its review comments, the diff (one GraphQL query fetches the comments and the closing issues together) | `intent.md`, `files.md`, `source.diff`, `tests.diff`, `signals.md`, `callers.md`, `comments.md`, `meta.json` |
| Plan (`review-plan`) | What should be tested? | intent, source diff, signals, non-test source | `plan.md` |
| Explain (`review-explain`) | What does the diff do, read from the code alone? Then: why, what did the PR remove, and do its claims hold? At Standard, removed behaviour, claims, signals and shared-code impact; at Deep every hunk | source diff, signals, callers and source at head and base first; then intent | `explain.md` |
| Second explain (optional at Ultra) | What behavior does a separate model see in the same change? | pinned source context, independently of the first explanation | `second-explain.md` |
| Nearby (`review-nearby`) | Which bugs near the change are older than it, and are they filed? | the plan's and explainer's leads, source at the merge base, GitHub issues | `nearby.md`, `issues/*.md` drafts |
| Audit (`review-audit`) | Do the PR's tests cover the plan, and do they fail without the change? | plan, `tests.diff`, the revert check | `audit.md` |
| Execute (`review-execute`) | For high-risk cases no test proves: what does the real API answer? | audit | `execute.md`, `probes/` |
| Lenses (optional at Ultra) | Do the enabled security, data or migration checks reveal a gap? | pinned source and review context | `lenses.md` |
| Report (`review-report`) | Which findings should the reviewer act on? | stage results and cited code; what review threads and the project's non-findings already settle | `report.md`, `review.json` |
| Hand-off (`review-handoff`) | What can only a person check, and how do they check it quickly? | draft report, audit, execute | `checklist.md` |

- **Starting the run** is a script, not an agent. It splits the diff mechanically: the planner gets `source.diff`, and `tests.diff` is kept for the auditor. Generated files (lockfiles, snapshots) are left out of both, and so are files the project or the reviewer excludes (`exclude`, `--exclude`). What counts as a test or generated file: `configuration.md`, "Path kinds".
- **`signals.md`** lists facts pulled from the diff:
  - new and removed env vars;
  - removed export and route candidates;
  - removed behaviour;
  - hits from the project's own rules.

  `callers.md` lists source-only caller candidates for changed symbols. The explainer checks the PR's claims against these.
- **Execute** needs a `## Running the app` section in the project’s notes. **Manual testing** always gets a checklist when needed; optional hand-off preparation can start with a worktree without notes, then add seeded data or a running app when setup and isolation are verified ([Running the app](running-the-app.md)).

The review entry point starts the headless launcher, which runs the internal stages. Use `/reviewkit:review <N>` in the Claude Code plugin, `/review <N>` with manual Claude Code installation, or `$review <N>` in Codex, or `reviewkit review <N> --headless` in a terminal. The audit requires a completed plan.

## Rules that shape the findings

These came from real misses. Each one closes a way a review used to go wrong.

- **The planner never reads the PR's tests.** A plan written after reading them only repeats what the author already thought of.
- **Test our code, not the libraries'.** The plan tests our configuration, our wrappers, and how we handle results and errors. It never tests what a framework, ORM or SDK does on its own, and a missing test for library behaviour is never a gap.
- **Removed behaviour gets the same scrutiny as added behaviour.** A PR breaks things as often by what it stops doing.
  - `signals.md` lists removed code that wasn't just rewritten in place.
  - The planner adds a case for each removed block a user or the system could notice.
  - The explainer compares **effects, not calls**. It follows a removed call into the helper it called, lists each effect separately, and says what takes over each one, and in which situations.
  - Each row gets a fixed verdict: Replaced, Fewer situations, Dropped on purpose, Dropped and not explained, or Mechanical.
- **The explainer describes the diff before reading what the author says it does.** It writes `explain.md`'s "What the diff does" from `source.diff`, `signals.md`, `callers.md` and source at base and head only, then reads `intent.md` and compares. An effect the intent doesn't mention is "not explained". A claim the paraphrase doesn't support is a claims finding. A plausible but wrong description is easy to confirm once read, and harder to miss once the code has been described without it. `reviewkit check trace` checks the order (`blind-paraphrase`): in the explain subagent's log, or, when explain runs inline, across the coordinator's session, since an inline explain is claimed before plan. Only when plan already began in the session (a trivial candidate, or a resume) is the paraphrase written after the intent, and it says so.
- **High-risk cases are planned under broken conditions too.** For each high-risk case, the planner asks what it silently depends on: the screen open, the connection up, one session, fresh data, the role, the time, a background job. Where the code could behave differently, the broken variant becomes its own case.
- **The PR's claims are checked against the diff:**
  - a schema change without a stated backfill;
  - a new env var;
  - a new route without the permission check its siblings have;
  - a send without the project's gate;
  - a caller the PR didn't name.
- **A gap is a finding, not a manual check.** "Check manually" holds only what a person has to observe: a screen, a device, staging. When the code or a test already shows something isn't handled, that's a Should fix or a Blocker.
- **A Blocker needs proof.** A failing scenario at `path:line`, a test result, or a probe. A suspicion is a Should fix, worded "verify X".
- **Pre-existing bugs are kept apart from the PR's.** A bug found nearby needs proof that it already existed at the merge base. It then becomes a Follow-up with an issue draft, at most three per PR, and never counts against the author.

## Models and parallelism

| Stage | Claude | Codex | Why |
| --- | --- | --- | --- |
| Coordinator: context, plan, audit, execute, report, hand-off | your session's model | your session's model | one context, read once |
| Explain | your session's model, inline (Standard); Opus (Deep) | your session's model, inline (Standard); `gpt-6.1-sol`, medium effort (Deep) | the slowest stage and the subtlest: removed-behaviour analysis |
| Nearby (Deep and Ultra) | Haiku | `gpt-6-luna`, low effort | lookups at the merge base and `gh` searches |
| Finding verification | Haiku by default | `gpt-6-luna` by default, low effort | one batch of unproven claims and their cited code |

The installer lets you pick other models or turn off subagents.

Before rendering, the coordinator sends code-backed Should fix claims, including weak blockers demoted under the proof rule, to one model that differs from their sources. At Standard it sends only the demoted blockers, the claims that decide whether a PR is blocked; Deep and Ultra send them all. The batch contains each claim and its cited lines at the reviewed commit. A confirmation leaves the finding in place. A refutation moves it to **Also noted** as disputed and removes it from the verdict. Claims with no decision stay in place. The report and `review.json` count completed decisions and refutations. The settings key `stages.verifyFindings` disables the pass.

**Verifier token cost.** A single read-only Codex worker using GPT-6 Luna at low effort checked three curated claims against excerpts from [Prettier PR #20297](https://github.com/prettier/prettier/pull/20297), head `1437434d39a9557b898905cc2c72f161dce2feb7`. It confirmed one, refuted one and returned no decision on one. Codex reported 41,319 input tokens, including 19,968 cached tokens, and 217 output tokens. This measures the verifier invocation, including its startup context.

**Why not one subagent per stage?** It was tried on a real PR in Codex (decided 2026-10-09):
- Each stage cold-started and re-read the PR.
- The main session polled with `sleep` while it waited.
- The run used about three times the input tokens of a single-session run (9.35M against 3.05M), and took longer (13 min against 10.5).

Explain and nearby can run off the main path. The verifier adds a single short pass and reads the excerpts for its batch.

