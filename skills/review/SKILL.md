---
name: review
description: Use when the user asks, in any words, to review or re-review code with ReviewKit, a pull request, this branch, a commit, a range or uncommitted changes, or to test one without a code review (QA) ("review PR 12", "review my changes before I commit", "I fixed it, review again", "I did the manual checks, here's what I found", "post the review"), or asks about ReviewKit's settings, a review's cost, its setup for this repository, or cleaning up reviews. Not for reviewing code the user hasn't asked to have reviewed, nor for a pasted ReviewKit run prompt ("ReviewKit run 42-3 …"): the reviewkit skill discusses that one.
argument-hint: [<pr-number> | --commit <rev> | --range <base>..<head> | --uncommitted [--staged] [--intent <line>]] [--finish] [--lite|--standard|--deep|--ultra] [--qa] [--full] [--exclude <glob>]… [--post] | settings | cost <pr> | cancel <run> | clean
---

# ReviewKit: $ARGUMENTS

Advisory only: never approve, request changes or merge. Posting comments and filing issues require showing the exact text and an explicit yes.

Resolve `<root>` from the supplied skill path by following any manual installation symlink and going two directories up from the skill directory. Claude Code plugins also expose `${CLAUDE_PLUGIN_ROOT}`. Run `bash "<root>/hooks/session-start.sh" --first-use` before any utility or review command. This initializes personal settings when the host skipped SessionStart. If the host blocks the settings write, use its normal permission prompt for the setup command. For other failures, show the diagnostic and stop.

Run commands in the repository under review. For each `reviewkit` command below, use `PATH="<root>/bin:$PATH" reviewkit ...` so it uses this installation's bundle, including when SessionStart cannot set PATH. When passing `<cli>` to a skill, pass the absolute `<root>/bin/reviewkit` path. Bind `<entry>` to `/reviewkit:review` for Claude Code plugins, `/review` for manual Claude Code installation, or `$review` for Codex. If a review command reports a GitHub authentication failure, show its diagnostic and suggest `gh auth login`.

`reviewkit help` lists only the commands a person types. The lifecycle commands this skill and the stage skills run (`work`, `submit`, `next`, `stage`, `finding add`, `report`, `check report`, `status --record` and the rest) are listed by `reviewkit help agent`, and `reviewkit help <command>` prints one's options.

## Understanding the request

People ask in their own words, and need not know any command or flag. Arguments, when given, win. Otherwise map the request, in this session's context, to what to run:

| The user says, for example | Run |
| --- | --- |
| "review PR 12", "review this PR" | Review: `run start 12`. With no number, `run start` alone picks the branch's open PR, else uncommitted work, else the branch's commits since the default branch, and prints what it picked |
| "review this branch" | `run start` with no target |
| "I fixed it", "re-review", "check again", after a review in this session or a past one | `run start N` for that PR: it reviews only the commits since the last finished review and rechecks its open findings. If the CLI says there are no new commits, the fixes aren't pushed: offer what its `Next:` line names, a `--range` review of local commits or an `--uncommitted` review, or to wait for the push |
| "review it again from scratch", "do a full review" | `--full` |
| "review my changes", "before I commit", "what I have so far" | `--uncommitted` (`--staged` for "what I staged"). Ask for a one-line intent only if they want more than Lite |
| "review commit abc", "review the last 3 commits" | `--commit abc`, `--range HEAD~3..HEAD` |
| "QA this PR", "what should I test?", "test it without a code review" | `--qa`: plan, execute and hand-off only, with a QA report instead of a code review. It needs a `## Running the app` section in `.reviewkit/project.md`: if the CLI refuses for want of it, relay its message and suggest running `reviewkit init` in a terminal in this repository. Uncommitted work also needs `--intent` |
| "go deeper", "be thorough" / "just a quick look" | `--deep` / `--lite`. At a head that was already reviewed, a level reviews it again in full |
| "resume run R", for a run started in `reviewkit ui` or left by another session | An explicit resume of R: below, under Review or resume. Don't start a new run for it |
| "I did the checks", results of the hand-off | `--finish` for that PR, with their results |
| "post it", "comment it on the PR" | `--finish --post` for that PR: closeout shows the exact text and asks before posting. If its newest run is already finished (a review that needed nothing more finishes on its own), follow "Post a finished review" in `references/resume.md` |
| "how much did that cost", "tokens" | `cost N` |
| "set up ReviewKit here" | Not from a session: tell them to run `reviewkit init` in a terminal in this repository. It explains the setup and starts an agent for it |
| "use a cheaper model", "turn off execute" | `settings` |
| "stop the review" | `cancel` with the run's id |
| "clean up the reviews" | `clean` |

Take N from the request or from this session's earlier review. When the request fits two rows, or names no target and the session has more than one review, ask in plain words which one they mean. Never ask the user for a flag name, and never start a review they didn't ask for. After a finished review, the CLI's `Next:` line says what a follow-up does: offer it in plain words.

## Utility requests

For `settings`, `cost`, `cancel` or `clean`, read `references/utilities.md` and follow it. It needs nothing below.

## Review or resume

Determine the host (`claude` or `codex`). Generate a UUID with `node -p 'require("node:crypto").randomUUID()'` once for this coordinating session and retain it as S for subsequent turns in that session. Prefix coordinator commands `run`, `work`, `submit`, `next`, `stage begin/done/fail/skip` and `budget` with `REVIEWKIT_SESSION="<S>"` in the same shell command as PATH. The headless launcher supplies this environment itself. A worker gets the stage spec only. For the inline trivial-plan exception, use the session prefix on its stage skip command.

Start with `reviewkit run start N --host <host>`, adding the requested level flag (`--lite`, `--standard`, `--deep` or `--ultra`; `--quick` is a deprecated alias for `--lite`), `--full` when asked for a review from scratch, `--post` when they asked to post it on the PR (so the delivered run waits for closeout instead of finishing on its own), and each quoted `--exclude <glob>`. With no target, omit N: the CLI prints which target it picked, and its key is N below. A PR with a finished review gets an incremental review of the new commits by default; `--since-last` is the old spelling of that default. Show the printed level, reason, Ultra note, mutation check availability, second explainer availability, explanation routing and token estimate verbatim. Never ask whether to switch to Ultra: the note only says it exists. If confirmation is required, the run is already waiting. On acceptance, run `reviewkit run resume R` before any stage. A QA (`--qa`) run's confirmation is accept or cancel only: Lite doesn't apply to it. If they choose Lite, use `--lite --replace-run R` with the same session, preserving the host, the target (N, or `--commit`, `--range`, `--uncommitted` with `--staged` and `--intent`), `--full` and exclusions. If they explicitly cancel, run `reviewkit run cancel R`. On a lock refusal, show the selected run id and use the resume instructions for an authorized continuation. To replace a different session's run, the reviewer must explicitly cancel that run first and select it by id with `--replace-run R`. If no new commits exist, show the report the CLI names, offer its `Next:` line in plain words, and stop.

For a commit, a range or uncommitted work, read `references/local-targets.md` before `run start`, or as soon as `run start` with no target picks one of them.

For `--finish`, an explicit resume, or a successful `--join`, use `reviewkit status N --json` to identify the selected active run. Report stale runs and require the reviewer to select one explicitly before continuing an older head. Keep the run id R and workspace from the CLI, plus the requested `--post` flag.

For a resume, --finish or successful --join, read `references/resume.md` before dispatching. It covers orphan recovery and required human results for a headless finish.

## Prepare manual testing early

For an interactive run, offer checklist only, worktree, seeded or running preparation while analysis proceeds. Use an asynchronous question when available and continue the independent review stages. Do not block the blind stages on this choice, infer selection from silence, or offer app preparation in headless Phase A. Checklist generation always happens in the report, including Lite, regardless of the answer or handoff setting.

If the reviewer selects preparation, write `<ws>/preparation-choice.json` with `{"level":"worktree|seeded|running","kinds":["web","device"]}` using their actual selection. Start `reviewkit prepare R --install` in the runtime's background shell facility, retain its handle and continue analysis without reading test code or execution results into the blind stages. Join the job before the hand-off; its result is app-preparation.json. A failed preparation never cancels the review or removes manual checks. If background commands aren't supported, leave preparation to hand-off. Do not start an app early: hand-off needs the cases and verified isolation instructions first. Lite has no hand-off stage: honor an explicitly selected worktree preparation, show its result with the checklist, and leave seeded/running preparation for an explicit manual-testing request.

## Start the revert check

When a `work` or `submit` reply has `revertCheck`, start its `command` with the runtime's background shell facility before acting on the rest of the reply, keep the handle, and go on without waiting or reading test evidence. The CLI includes it only when the check should start now. Running the command again is safe: it joins a running check or reuses a saved result. Never start the check otherwise. If the runtime cannot run commands in the background, ignore the field: audit runs the check.

## Dispatch loop

Apply the review input rule in `<root>/skills/review-pr/output-rules.md` when reading PR or issue content, diffs, or artifacts derived from them.

The CLI is the only authority for stage order and skips. Never keep a stage list or infer completion from files.

Pass the report spec's `verification` settings to the report step. The report runs inline and may use one generic verifier before rendering.

`work` and `submit` are the lifecycle. Each prints one line of JSON with a `status`. They do the stage-order, ownership, budget and output checks themselves. Do not call `next`, `stage spec`, `stage begin`, `stage done` or `evidence list` around them.

1. Run `reviewkit work R --host <host>`. On `claimed`, it has already begun `began` under a new `attempt` and returns its `spec`. A plain `work` (and the claim `submit` makes) takes only pending stages. It never begins finish or retries a failed stage: those are listed in `held` with their reason, and begin only with `work R --host <host> --stage <stage>`. It offers stages that run in a subagent first: after dispatching one, run `work` again. An inline explain comes next, before plan, so its "What the diff does" is written before this session reads `intent.md`. After an inline claim, do that stage and submit it before claiming more. Otherwise act on `status`:
   - `available`: a stage can be claimed (a reply to `submit --no-claim`, or to a repeated submission). Run `work`.
   - `running`: wait for the completion notification of a worker with a known live handle. If none is observable, use the resume instructions above. Never poll files, sleep or repeat `work`. Report any failed stage in `held` as a blocker meanwhile.
   - `held`: nothing runs and every ready stage must be claimed by name. For finish, claim it with `--stage finish` once the reviewer is ready for closeout. For a failed stage, report its reason; claim it by name only once the blocker is resolved.
   - `decision`: the budget is spent. Mark the run waiting with `reviewkit run wait R --reason reviewer --why "budget decision"` and ask once, in one short question showing tokens used, the budget and the optional stages left (`budget`). Offer to continue with a revised budget (`reviewkit budget R --continue <tokens>`) or finish with explicit coverage limits (`reviewkit budget R --finish`). Resume with `reviewkit run resume R` before applying the decision, then run `work` again.
   - `preparing`: `run start` is still setting the run up. Wait for it to print the run, then run `work` again. Never resume or cancel a preparing run.
   - `finished`: show the report and stop. With `finishedOnDelivery` (a `submit` of report or hand-off when nothing needed the reviewer), the CLI already did closeout's recording (final report, usage, finding statuses): run `reviewkit closeout R` and relay its lines as the finish skill's final message does, then stop. Never claim finish for it. `abandoned` or `interrupted`: show the disposition and stop.
   - `waiting` after a `submit` of report or hand-off: the review is delivered, and closeout needs the reviewer for `waitingReason` ("hand-off pending", "2 issue drafts", "post requested"). If they have already answered in this session (their results, a declined hand-off, an explicit finish or post request), run `reviewkit run resume R`, claim finish with `work R --host <host> --stage finish` and follow its skill. Otherwise relay `reviewkit closeout R`, say in one line what it waits for and that `<entry> N --finish` closes it later, and stop. Any other `waiting`: show `message` and use the resume instructions. `blocked` with `unavailable`: report each stage and its reason as a blocker; otherwise show `message` and use the resume instructions.
2. Follow the spec's execution mode, model, reasoning effort, skill path, inputs, output contract and instructions. Pass its absolute `cli` path to the skill as `<cli>`. Read paths only as permitted by the skill. Do not preload stage outputs or tests. `spec.evidence.current` holds the ledger as of the claim; pass it on instead of listing it again.
3. Dispatch a **generic** subagent when the spec says `subagent`, with the spec as its task and its model/effort as runtime arguments (for `inherit`, omit an explicit model override). Never use named agents or install agent files. For `second-explain`, run only in a fresh subagent with its requested model. If the runtime cannot set that model or start the subagent, run `reviewkit stage fail R second-explain --attempt <attempt> --reason "<observed blocker>"`, then `reviewkit stage skip R second-explain --reason "<observed blocker>"` and continue. Apply these same actions if the worker cannot return its explanation with the model it actually used. Never fall back inline for this stage. For other stages, if the runtime cannot set the requested model or cannot spawn agents, report that once, run the stage inline, and submit it with `--inline-reason "<why>"`, which records the reason on the stage for status and the report header. A spec that says `inline` gives its reason in `execution.reason`; follow it without `--inline-reason`. Run inline stages one at a time in the order claimed, reusing evidence already read. Never inspect PR tests before the planner is complete. Workers follow stage instructions but never run lifecycle commands (`work`, `submit`, `stage begin/done/fail`) and never start another run. Give a worker only its spec, not the coordinator's accumulated context. Never message it while running.
4. When the stage's work completes, run the `submit` command from the claim: `reviewkit submit R <stage> --attempt <attempt> --host <host>`. For `second-explain` or a stage that can produce findings, add `--model <id>` with the model that actually did the work, including the session model for inline work and fallbacks. Omit it if the model is unknown. Add `--no-claim` instead of `--host` when you are not ready to take on more work, for example while an inline stage is in progress or before a reviewer pause. On success it marks the stage done and returns the next claim, the same as `work`. Continue from step 1 with that result.
5. If `submit` refuses, the stage is still running under the same attempt: fix what the diagnostic names and submit again. If the work itself failed or cannot be fixed, run `reviewkit stage fail R <stage> --attempt <attempt> --reason "<observed error>"` and report the blocker. Never mark failed work done. Retry a failed stage only when the blocker is resolved, by claiming it with `work R --host <host> --stage <stage>`. A stage interrupted by an ownership recovery has no other blocker: claim it by name after the recovery. If a reply was lost, run the same `submit` again: it returns the claim it made the first time and begins nothing new. If a stage is running and you hold no attempt for it (a lost `work` reply, or a run begun before attempts were recorded), confirm its worker stopped, then take it over with `work R --host <host> --stage <stage> --adopt`.
6. If a stage returns **pause for reviewer**, submit it with `--no-claim` once its deliverable is ready, run `reviewkit run wait R --reason reviewer` (a `waiting` reply has already recorded it; running it again keeps its reason) and stop until the reviewer resumes. Do not trim or finish early. The stage skill handles reviewer interaction and closeout. Pass `--post` only to the inline closeout skill; it still asks before posting.

Before an inline stage asks for a reviewer decision, run `reviewkit run wait R --reason reviewer --why "<what you ask, in a few words>"` (for the hand-off's preparation question: `--why "choose the hand-off preparation"`), so `status` and `reviewkit ui` say what the run waits for if the reviewer walks away. Run `reviewkit run resume R` when the answer arrives, then continue that stage. For an explicit cancellation, stop known workers and cancel R. A subagent never asks the reviewer or files/posts anything: it records a blocker instead. On completion show the full final report.

## Headless Phase A

When launched with an existing headless run, read `references/headless.md` before dispatch. That branch skips setup, selection, execution, questions and external writes.
