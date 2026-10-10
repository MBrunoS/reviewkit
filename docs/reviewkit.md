# ReviewKit: AI-assisted PR review

> **Audience:** anyone reviewing a PR with the agent tooling (Claude Code or Codex), or changing that tooling (`scripts/review/`, `skills/review-*`). `<root>` below is where the tool is installed (`reviewkit root`). It explains how to run a review, what each stage checks, how to read the report, and what the review can't see.

The review tooling prepares a PR review for a person. An agent plans the tests the change needs, explains the diff against its stated intent, checks whether the PR's tests actually depend on the change, probes untested cases against a local copy of the app, and writes one short report. In a project whose notes say how to run the app, it can then set up the PR locally, with data and logins, for the checks only a person can do. **It is advisory.** It never approves, requests changes, merges, comments, or files issues on its own. The reviewer decides, and nothing reaches GitHub without their confirmation in the session.

## Before you start

- **The tool is installed:** `./install.sh` in this repository (see the README). It puts `reviewkit` on your PATH and links the skills and subagents into Claude Code and Codex.
- **The `gh` CLI** is logged in. The tooling reads PRs and issues with it.
- **The repository has an `origin` remote on GitHub.** Reviews run from inside it.

The review is only as good as the PR's intent. The planner works from the PR body and the linked issue: their acceptance criteria and decisions. A PR template that asks for them helps (`.github/pull_request_template.md` in this repository is one). A vague PR gets a vague plan, and the report says so.

## Your settings

The installer asks which optional stages a full review runs, and stores the answers in `~/.config/reviewkit/settings.json` (`$XDG_CONFIG_HOME/reviewkit`, or `$REVIEWKIT_CONFIG_DIR`). Edit the file, or re-run `./install.sh`.

```json
{ "subagents": true, "stages": { "nearby": true, "revertCheck": true, "execute": true, "handoff": true } }
```

- **Always on:** plan, explain, audit and the report. The report needs the explanation, and the audit needs the plan.
- **Execute and hand-off** run only in projects whose notes say how to run the app (a `## Running the app` section in `.reviewkit/project.md`), whatever the setting.
- **`subagents: false`** runs explain and nearby inline, in the main session.

`reviewkit settings` prints what a review in the current repository will run. `/review-pr` reads it first, and lists every skipped stage, with the reason, under the report's header.

## Project setup

Nothing is required: with no setup, a repository gets plan, explain, nearby, audit (with the revert check, for vitest tests) and the report. Two optional files in `.reviewkit/`, committed so the whole team shares them, make the review fit the project:

- **`project.md`**, prose every stage reads: where things live, the project's risk checklist rows, its test levels, claim checks, what counts as a Blocker there, and which libraries are third-party. A `## Running the app` section turns on execute and the hand-off (see "The hand-off").
- **`config.json`**, what the scripts need:

| Field | What it does |
| --- | --- |
| `paths.test`, `paths.generated`, `paths.docs`, `paths.config` | Extra path regexes per kind, added to the built-in ones. Test paths are hidden from the planner; generated ones from every diff; only source is reverted by the revert check |
| `neverTrivial` | Paths that make a PR ticked "trivial" not trivial |
| `trivialCheckbox` | Regex for the PR template's "trivial change" checkbox (`""` turns the fast path off) |
| `signals` | Project rules for `signals.md`: `{ title, files, added?, unlessFiles?, unlessLines?, note? }`. A file regex alone reports changed files; `added` reports matching added lines; the note prints when the `unless…` condition doesn't show up in the diff |
| `mobileRoot` | The mobile app's root, which turns on device-platform requirements |
| `revert.vitestConfigs` | `{ match, config }`: run matching tests with this config instead of the nearest one |

**`/review-init`** drafts both files from the repository, and writes them only once you approve. **`reviewkit check-config`** validates a config:
- it fails on invalid JSON, a field of the wrong type, or a regex that doesn't compile. In JSON, a backslash is written twice;
- it shows how every tracked file is classified, with a count and samples per kind;
- it warns about patterns that match nothing, test helpers classed as source, and files hidden as generated.

Pass `--config <file>` to check a draft, or `--json` for agents.

## Running a review

| Command (Claude) | Codex | What it does |
| --- | --- | --- |
| `/review-pr <N>` | `$review-pr <N>` | Phase A: every stage, a draft report, then the hand-off offer |
| `/review-pr <N> --finish` | `$review-pr <N> --finish` | Phase B, from any session: merges your hand-off results into the final report |
| `/review-pr <N> --post` | `$review-pr <N> --post` | Same as `/review-pr`, and at the end offers to post the report as a PR comment |

The stages also run on their own, in this order: `/review-plan`, `/review-explain`, `/review-nearby`, `/review-audit` (refuses to run without a plan), and, in a project whose notes say how to run the app, `/review-execute` and `/review-handoff`.

**Phase A** runs (see "Models and parallelism" below):
1. Context, then the revert check in the background.
2. Explain, then nearby, in background subagents.
3. Plan, audit and execute, in the main session.
4. A draft `report.md`.

It then lists what only a person can check and **asks** whether to prepare it: web, device, both or none. Nothing heavy starts before you answer. With "none", it goes straight to Phase B.

**Phase B** starts when you say "done" in the same session, or run `--finish` later. Everything it needs is on disk in `.review/pr-<N>/`.

## What each stage does

| Stage | Question it answers | Reads | Writes |
| --- | --- | --- | --- |
| Context (`reviewkit context`) | What changed, and what does the PR claim? | the PR, linked issues, the diff | `intent.md`, `files.md`, `source.diff`, `tests.diff`, `signals.md`, `meta.json` |
| Plan (`review-plan`) | What should be tested? | intent, source diff, signals, non-test source | `plan.md` |
| Explain (`review-explain`) | What does each part of the diff do, why, and what did the PR remove? | intent, source diff, signals, source at head and base | `explain.md` |
| Nearby (`review-nearby`) | Which bugs near the change are older than it, and are they filed? | the plan's and explainer's leads, source at base, GitHub issues | `nearby.md`, `issues/*.md` drafts |
| Audit (`review-audit`) | Do the PR's tests cover the plan, and do they fail without the change? | plan, `tests.diff`, revert check | `audit.md` |
| Execute (`review-execute`) | For high-risk cases no test proves: what does the real API answer? | audit | `execute.md`, `probes/` |
| Hand-off (`review-handoff`) | What can only a person check, and how do they check it quickly? | draft report, audit, execute | `checklist.md` |

Rules that shape the results:

- **The planner never reads the PR's tests.** It writes the plan before anything opens `tests.diff` or a test file. A plan written after reading the tests only repeats what the author already thought of.
- **Removed behaviour gets the same scrutiny as added behaviour.** `signals.md` lists removed code that wasn't just rewritten in place: base line numbers, the enclosing function, and where the same line reappears. The planner adds a case for each block that did something a user or the system could notice. The explainer compares **effects, not calls**: it follows a removed call into the helper it called, lists each effect separately, and says what takes over each one and in which situations. Each row's verdict is one of Replaced, Fewer situations, Dropped on purpose, Dropped, not explained, or Mechanical. The report header says how many weren't fully replaced, and `reviewkit check-report` holds it to that.
- **High-risk cases are also planned under broken conditions.** For each H case, the planner asks what it silently depends on: the screen open, the connection up, one session, fresh data, the role, the time, a background job. Where the code could behave differently, it adds that variant. Every hand-off check gets a "break a condition" step.
- **The PR's claims are checked against facts from the diff:**
  - Schema or migrations changed?
  - New env vars?
  - New routes without the permission check their siblings have?
  - Outbound sends without the project's gate?
  - Callers the PR didn't name?
  - Anything the project's own `signals` rules flag.
- **A gap is a finding, not a manual check.** "Check manually" holds only what a person has to observe: a screen, a device, staging. An uncovered high-risk case, or a removed behaviour the code shows isn't fully replaced, is a Should fix or a Blocker.
- **Library behaviour is never a gap.** The plan tests our configuration, our wrappers, and how we handle results and errors. It never tests what a framework, ORM or payment SDK does on its own.
- **Pre-existing bugs are kept apart from the PR's.** A bug found nearby, with proof at the merge base, becomes a Follow-up with an issue draft, at most three per PR. It never counts against the author.

## Models and parallelism

The coordinator runs plan, audit, execute, the report and the hand-off itself, in one session. Those stages read mostly the same diff and code, so one warm context reads it once. Two stages run in background subagents on pinned models, because nothing on the main path needs them before the report:

| Stage | Claude | Codex | Why |
|---|---|---|---|
| Coordinator: plan, audit, execute, report, hand-off | your session's model | your session's model | one context, read once |
| Explain | Opus | `gpt-6.1-sol`, medium effort | the slowest stage, and the subtlest: removed-behaviour analysis |
| Nearby | Haiku | `gpt-6-luna`, low | lookups at the merge base and `gh` searches |

```
context ─┬─ revert check (background) ─────┐
         ├─ plan ───────────────────────── audit ── execute ──┬── report
         └─ explain (subagent) ── nearby (subagent) ──────────┘
```

- **The plan stays blind by ordering.** It comes first in the coordinator's session, and `tests.diff` is first opened by the audit.
- **No polling.** The coordinator learns that a subagent finished from the runtime, checks only at stage boundaries, and blocks on the runtime's wait just before the report. It never messages a running agent.
- **No subagents?** The coordinator runs explain and nearby itself too, in order.

**Why not one subagent per stage?** That was tried on a real PR in Codex. Each stage cold-started and re-read the PR, and the main session polled with `sleep` while it waited. The run used about three times the input tokens of a single-session run (9.35M against 3.05M) and took longer (13 min against 10.5).

The agents are thin wrappers in `.claude/agents/review-*.md` (Claude) and `.codex/agents/review-*.toml` (Codex). Each only points at its skill, so the stage logic lives in one place. To move a stage to another model, change `model` in both files and the table in `<root>/skills/review-pr/SKILL.md`. Claude's agents can't use a browser: their `tools` list leaves it out.

## The revert check

`scripts/review/revert-check.ts` answers one question: **do the PR's tests fail when the change is taken away?**

How it works:
- In a temp worktree, it runs the PR's changed test files at the head.
- It then puts every non-test source file back to the merge base, keeping the tests, and runs the same files again.
- It never runs the full suite (the merge queue does that), and never touches your checkout, `.env` or the git stash.
- **`--database-url`** runs database tests against a local database you name. A schema-changing PR then runs both sides on one schema, so its DB results are inconclusive.

| Verdict | Meaning |
| --- | --- |
| `detects-change` | Passed at head, failed an expectation after the revert. The test proves the change. |
| `crashed` | Failed only because the new code doesn't exist at the base (missing export, "is not a function"). Weak evidence. |
| `still-passes` (new case) | Passes either way. Either a deliberate negative control ("stays 404") or a test that doesn't test the change. The auditor judges which. |
| `still-passes` (edited case) | An existing guard updated for the new behaviour. Expected. |
| `not-run` | Skipped at head, usually a DB test without a database. Unverified, not passing. |
| `broken-at-head` | Failed before anything was reverted: environment or flake. Tests that need a third-party key the review environment lacks land here. |

## Reading the report

`report.md` is about a screen long and stands on its own. It opens with a verdict line, for example:

```
0 blockers · 2 should fix · 1 test improvement · 0 follow-ups: nothing blocks; 2 asks before approving
```

| Category | Means | What you do |
| --- | --- | --- |
| **Blocker** | Proof that the change is wrong or unsafe: a failing scenario at `path:line`, a test or probe result. | Request changes |
| **Should fix** | Not proven right, or a claim that isn't true ("verify X"). | Ask before approving; the author may waive it with a reason |
| **Test improvement** | Tests exist but could be stronger. | The author's call |
| **Follow-up** | Real, but not this PR's job. | File separately; the agent offers its draft |

A Blocker without proof is demoted to Should fix. Every Blocker and Should fix carries What happens, Evidence, why it's in that category, and Fix, so it can be pasted into a PR comment. The full definitions and caps are in `<root>/skills/review-pr/categories.md`.

The report also always has "What this PR does" and "How it's built" (links to the code at the reviewed commit). It may also have:
- **Verified:** what tests, the revert check or a probe proved;
- **Checked by hand:** your hand-off results;
- **Check manually** and **On device:** what nobody checked.

## The hand-off

Execute and the hand-off need the project's notes to say how to run the app: a `## Running the app` section in `.reviewkit/project.md`. It covers how to start the app from a fresh checkout on a throwaway database, how to sign in as each role, how to turn on a feature flag, and where the web app's routes are defined. `/review-init` drafts it when the repository shows how. Without it, both stages are skipped and the report lists the manual checks.

When you accept the hand-off, the agent:

- checks the PR head out into a temp worktree and starts it the way the notes say: server, worker, and the web app if you picked web, on free ports and a throwaway database;
- creates logins for every role the checks need, and prints them;
- turns on the PR's feature flag for that user or tenant only;
- seeds the data each check starts from, through the API;
- writes `checklist.md`. Each check has a deep link, the login to use, exact steps and the expected result, plus a **"break a condition"** step: the screen closed when the event arrives, a second session in a private window, the network offline and back, a lesser role.

Record each result as pass, fail or skip, in `checklist.md` or by telling the agent; chat wins where they disagree. Then say "done", or run `--finish` later.

**Mobile.** The checklist gives a command that starts the mobile bundler from the app's worktree, on its own port, pointed at the app's LAN address. Open your installed dev client on a phone or simulator on the same network. Changes to native code need a development build from that worktree. The bundler is your process: stop it with Ctrl-C before finishing.

**Staging only.** Checks that need a real third-party call (payments, email or SMS delivery, maps) can't run locally, where the app has no live keys. They're listed as "check on staging after deploy".

The app stops when the review finishes. To stop it sooner: `reviewkit cleanup <N>`, which also removes the workspace.

## The pieces

| Path | What it is |
| --- | --- |
| `<root>/skills/review-pr/` | The coordinator (`SKILL.md`) and the finding categories (`categories.md`) |
| `<root>/skills/review-{plan,explain,nearby,audit,execute,handoff}/` | One stage each; `agents/openai.yaml` makes them invocable in Codex |
| `<root>/agents/claude/review-*.md`, `<root>/agents/codex/review-*.toml` | The subagent each background stage runs in, with its model; they point at the skills |
| `<root>/bin/reviewkit` | The command every skill runs; it runs the scripts below with the tool's own dependencies |
| `install.sh` | Checks prerequisites, installs dependencies, starts the installer |
| `scripts/review/config.ts` | Reads `.reviewkit/config.json` |
| `scripts/review/settings.ts` | Your stage settings (`reviewkit settings`) |
| `scripts/review/check-config.ts` | Validates a project config (`reviewkit check-config`) |
| `<root>/skills/review-init/` | Drafts `.reviewkit/` for a repository |
| `scripts/install/` | The installer: prompts (`main.ts`), choices to files (`plan.ts`), files and manifest (`apply.ts`) |
| `scripts/review/context.ts` | Builds the workspace; removes workspaces of closed PRs |
| `scripts/review/signals.ts` | Facts from the diff (env vars, changed symbols, removed behaviour, the project's rules) |
| `scripts/review/paths.ts` | What counts as test, source, docs, config or generated; mobile platform rules |
| `scripts/review/revert-check.ts` | The revert check |
| `scripts/review/check-report.ts` | Validates `report.md`: structure, links, the removed-behaviour count against `explain.md`; `--final` refuses a report whose hand-off is still pending |
| `scripts/review/cleanup.ts`, `reviewkit purge` | Cleanup (below) |
| `.review/pr-<N>/` | The workspace of one review, in the reviewed repository; listed in its `.git/info/exclude`, not its `.gitignore` |

## Isolation and safety

- **Your checkout is never touched.** The PR is fetched into `refs/review/pr-<N>`; the revert check works in a temp worktree.
- **Never your dev database or `.env`.** Execute and the hand-off use a throwaway database. `--database-url` refuses non-local hosts and the `.env` URL.
- **No live keys.** The app is started with the environment the project's notes describe, never from the checkout's `.env`.
- **No dev server.** Requests go only to the app the review started, never to your dev server or staging. The planner, auditor and hand-off never drive a browser; UI checks are for a person.
- **Nothing reaches GitHub without you.** Issue drafts are offered one by one; `--post` asks before commenting.
- **LAN exposure.** For device checks the app listens on your network while it runs. It holds test data only and has no live keys.

## Cleanup

Cleanup is automatic. A finished review keeps only `report.md` and any issue drafts you didn't file, and stops the local app if one was started. The next review in the checkout removes the workspaces of closed PRs and leftover temp worktrees.

To remove everything the tooling ever created, in every worktree of the repo (local app processes, temp worktrees, `.review/` and `refs/review/*`):

```bash
reviewkit purge --dry-run   # list only
reviewkit purge             # remove
```

A review running in another session breaks if you purge.

## Not covered yet

- **The revert check runs vitest only.** For other runners it reports "not applicable" and the auditor reasons about the tests by hand, labelled as not run.
- **Execute and the hand-off** follow the project's `## Running the app` notes literally. They haven't been run end to end in this form yet.
- **e2e suites** never run in the review.
- **Mobile** is checked by a person on their own device.
- **The hybrid flow is untested end to end.** The per-stage version ran once in Codex (see "Models and parallelism"); the hybrid hasn't run yet. Codex's model slugs change between releases, and `codex debug models` doesn't list them all: probe one with `codex exec -m <slug> "reply ok"`.
- **Codex** hasn't run execute or the hand-off yet. They need long-running processes, which Codex's sandbox may require escalation for. Codex keeps `.git` read-only, so approve the escalation `reviewkit context` and the revert check ask for. An approval can come from a background subagent's thread (the scout's `gh issue list`): the CLI labels it with its source, and `o` opens that thread.
- **Never a merge gate.** A CI check on the PR template's mobile platforms was discussed and not built.

## Reporting a miss

When someone finds a bug the review should have caught, tell whoever maintains the tooling, with the PR, the bug, and which stage should have seen it. Misses are what tune the planner and explainer. A rule specific to one library or pattern is only added once misses like it recur.

## Tests

`tests/unit/review/` covers the deterministic parts: path classification, signals (including removed behaviour), report validation, cleanup selection, and stopping a local app. Run them with `pnpm test`, and the typecheck with `pnpm typecheck`. The skills themselves are instructions, so they're tested by running reviews.
