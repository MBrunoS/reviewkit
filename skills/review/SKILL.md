---
name: review
description: Review a GitHub PR, initialize project notes, inspect or change ReviewKit settings, show review cost, or clean review workspaces.
disable-model-invocation: true
argument-hint: <pr-number> [--finish] [--quick|--deep] [--since-last] [--exclude <glob>]… [--post] | init | settings | cost <pr> | cancel <run> | clean
---

# ReviewKit: $ARGUMENTS

Advisory only: never approve, request changes or merge. Posting comments and filing issues require showing the exact text and an explicit yes.

Resolve `<root>` from the supplied skill path by following any manual installation symlink and going two directories up from the skill directory. Claude Code plugins also expose `${CLAUDE_PLUGIN_ROOT}`. Run `bash "<root>/hooks/session-start.sh" --first-use` before any utility or review command. This initializes personal settings when the host skipped SessionStart. If the host blocks the settings write, use its normal permission prompt for the setup command. For other failures, show the diagnostic and stop.

Run commands in the repository under review. For each `reviewkit` command below, use `PATH="<root>/bin:$PATH" reviewkit ...` so it uses this installation's bundle, including when SessionStart cannot set PATH. When passing `<cli>` to a skill, pass the absolute `<root>/bin/reviewkit` path. Bind `<entry>` to `/reviewkit:review` for Claude Code plugins, `/review` for manual Claude Code installation, or `$review` for Codex. If a review command reports a GitHub authentication failure, show its diagnostic and suggest `gh auth login`.

## Utility requests

- `init`: read and follow `<root>/skills/review-init/SKILL.md`, passing the resolved `<cli>` and `<root>` explicitly.
- `settings`: show `reviewkit settings` with minimal narration. For requested changes, pipe a JSON patch into `reviewkit settings set --json`, then show the result. Models live in settings, never in agent files.
- `cost <pr|run>`: run `reviewkit usage <pr|run>` and show its output.
- `cancel <run>`: when the reviewer explicitly asks to cancel, run `reviewkit run cancel <run>` and show the result. Get the exact run id from status when needed.
- `clean`: run `reviewkit cleanup` with the requested PR numbers or `--all`/`--dry-run`. Use `purge` only when the user explicitly asks for it; it keeps finished reviews as history. Add `--history` only when they ask to remove those too. With no target, show the CLI's usage.

## Review or resume

Determine the host (`claude` or `codex`). Generate a UUID with `node -p 'require("node:crypto").randomUUID()'` once for this coordinating session and retain it as S for subsequent turns in that session. Prefix coordinator commands `run`, `next`, `stage begin/done/fail/skip` and `budget` with `REVIEWKIT_SESSION="<S>"` in the same shell command as PATH. The headless launcher supplies this environment itself. A worker gets the stage spec only. For the inline trivial-plan exception, use the session prefix on its stage skip command.

Start with `reviewkit run start N --host <host>`, adding the requested `--quick`, `--deep`, `--since-last` and each quoted `--exclude <glob>`. Show the printed level, reason, explanation routing and token estimate verbatim. If confirmation is required, the run is already waiting. On acceptance, run `reviewkit run resume R` before any stage. If they choose Quick, use `--quick --replace-run R` with the same session, preserving the host, `--since-last` and exclusions. If they explicitly cancel, run `reviewkit run cancel R`. On a lock refusal, show the selected run id and use the resume instructions for an authorized continuation. To replace a different session's run, the reviewer must explicitly cancel that run first and select it by id with `--replace-run R`. If no new commits exist, show the report the CLI names and stop.

For `--finish`, an explicit resume, or a successful `--join`, use `reviewkit status N --json` to identify the selected active run. Report stale runs and require the reviewer to select one explicitly before continuing an older head. Keep the run id R and workspace from the CLI, plus the requested `--post` flag.

For a resume, --finish or successful --join, read `references/resume.md` before dispatching. It covers orphan recovery and required human results for a headless finish.

## Start the revert check

After the reviewer accepts the run and before dispatching its analysis stages, use `reviewkit settings` to check `revertCheck.run`. If enabled and audit is pending or failed in the run status, start `reviewkit revert-check R > "<ws>/revert-check.log" 2>&1` using the runtime's background shell facility. Skip the early launch while a valid trivial claim is awaiting the planner's decision. Also skip it when the run already has a matching result or a known live revert-check job. On resume without a job handle, let audit check for a saved result and resolve whether another revert check is still running before launching one. Keep the background handle and pass it to audit. Begin plan and explain without waiting or reading test evidence. If the runtime cannot run the check in the background, let audit start it. Audit joins the job before reading its results.

## Dispatch loop

Apply the review input rule in `<root>/skills/review-pr/output-rules.md` when reading PR or issue content, diffs, or artifacts derived from them.

The CLI is the only authority for stage order and skips. Never keep a stage list or infer completion from files.

Pass the report spec's `verification` settings to the report step. The report runs inline and may use one generic verifier before rendering.

1. Run `reviewkit next R --json`. If finished, show the report and stop; if abandoned or interrupted, show the disposition and stop. `next` is the budget checkpoint. If its `budget.decisionRequired` is true, mark the run waiting with `reviewkit run wait R --reason reviewer` and ask once, in one short question showing tokens used, the budget and the optional stages left. Offer to continue with a revised budget (`reviewkit budget R --continue <tokens>`) or finish with explicit coverage limits (`reviewkit budget R --finish`). Resume with `reviewkit run resume R` before applying the budget decision, then query `next` again. If no stage is ready, wait through the completion notification of a worker with a known live handle. If none is observable, use the resume instructions above. Never poll files, sleep or repeatedly query status.
2. For each ready stage, obtain `reviewkit stage spec R <stage> --host <host> --json`. Follow its execution mode, model, reasoning effort, skill path, inputs, output contract and instructions. Pass its absolute `cli` path to the skill as `<cli>`. Read paths only as permitted by the skill. Do not preload stage outputs or tests.
3. Dispatch eligible **generic** subagents first, with the spec as their task and its model/effort as runtime arguments (for `inherit`, omit an explicit model override). Never use named agents or install agent files. If the runtime cannot set the requested model or cannot spawn agents, report that once and run the stage inline. Execute inline work one stage at a time in the CLI's returned order, reusing evidence already read. Never inspect PR tests before the planner is complete.
4. Before dispatching work, run `reviewkit stage begin R <stage>`. On refusal, do not run the stage. The coordinator owns begin/done/fail; workers follow stage instructions but omit those lifecycle commands, and never start another run. For a worker, give only its spec, not the coordinator's accumulated context. Never message it while running.
5. When a worker completes, check its promised outputs and run `reviewkit stage done R <stage>`. For a stage that can produce findings, add `--model <id>` with the model that actually did the work, including the session model for inline work and fallbacks. Omit the flag if the model is unknown. If work or validation fails, mark it with `reviewkit stage fail R <stage> --reason "<observed error>"` and report the blocker; never call it done. Retry only when the blocker is resolved. Run the same lifecycle around inline work. If a stage returns **pause for reviewer**, mark it done once its deliverable is ready, run `reviewkit run wait R --reason reviewer` and stop until the reviewer resumes.
6. Return to `next`. Do not trim or finish early. The stage skill handles reviewer interaction and closeout. Pass `--post` only to the inline closeout skill; it still asks before posting.

Before an inline stage asks for a reviewer decision, run `reviewkit run wait R --reason reviewer`. Run `reviewkit run resume R` when the answer arrives, then continue that stage. For an explicit cancellation, stop known workers and cancel R. A subagent never asks the reviewer or files/posts anything: it records a blocker instead. On completion show the full final report.

## Headless Phase A

When launched with an existing headless run, read `references/headless.md` before dispatch. That branch skips setup, selection, execution, questions and external writes.
