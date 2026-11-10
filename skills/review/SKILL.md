---
name: review
description: Review a GitHub PR, initialize project notes, inspect or change ReviewKit settings, show review cost, or clean review workspaces.
disable-model-invocation: true
argument-hint: <pr-number> [--finish] [--quick|--deep] [--since-last] [--post] | init | settings | cost <pr> | clean
---

# ReviewKit: $ARGUMENTS

Advisory only: never approve, request changes or merge. Posting comments and filing issues require showing the exact text and an explicit yes.

Resolve this skill's installed directory from its supplied skill path (follow symlinks for the fallback installer). The plugin root is two directories above that directory. Use the absolute `<root>/bin/reviewkit` for every CLI call, including calls from stage skills. In Claude Code `${CLAUDE_PLUGIN_ROOT}` can locate the same root; in Codex use the supplied skill path. Do not assume bin/ is on PATH, search user caches, or install dependencies. Run commands in the repository under review. If prerequisites are missing, show the one-line result of `sh <root>/hooks/session-start.sh` and stop.

## Utility requests

- `init`: read and follow `<root>/skills/review-init/SKILL.md`.
- `settings`: show `reviewkit settings` with minimal narration. For requested changes, pipe a JSON patch into `reviewkit settings set --json`, then show the result. Models live in settings, never in agent files.
- `cost <pr|run>`: run `reviewkit usage <pr|run>` and show its output.
- `clean`: run `reviewkit cleanup` with the requested PR numbers or `--all`/`--dry-run`. Use `purge` only when the user explicitly requests a complete purge. With no target, show the CLI's usage.

## Review or resume

Determine the host (`claude` or `codex`) from the current runtime. Start with `reviewkit run start N`, passing only the requested `--quick`, `--deep`, `--since-last`. Show the printed level, reason, explanation routing and token estimate verbatim. If the output requires confirmation, wait for the reviewer's choice before any stage. If they choose Quick, replace the unstarted run with `--quick --replace` and retain `--since-last` if supplied. On a lock refusal, report it; use `--join` or `--replace` only when the reviewer authorizes continuing or replacing that run. If no new commits exist, show the report it names and stop.

For `--finish` or an explicit resume, use `reviewkit status N --json` to find the newest active run; do not start a new one. Report stale runs and require the reviewer to select one explicitly before continuing an older head. With `--finish`, refuse to continue if `next` does not offer finish yet; show status instead. Keep the run id R and workspace from the CLI, plus the requested `--post` flag. Pass them to inline stages. Read `.reviewkit/project.md` if present.

## Dispatch loop

The CLI is the only authority for stage order and skips. Never keep a stage list or infer completion from files.

1. Run `reviewkit next R --json`. If finished, show the report and stop; if abandoned, report that and stop. If no stage is ready, wait for the running worker through the runtime's completion notification. Never poll files, sleep or repeatedly query status.
2. For each ready stage, obtain `reviewkit stage spec R <stage> --host <host> --json`. Follow its execution mode, model, reasoning effort, skill path, inputs, output contract and instructions. Read paths only as permitted by the skill. Do not preload stage outputs or tests.
3. Dispatch eligible **generic** subagents first, with the spec as their task and its model/effort as runtime arguments (for `inherit`, omit an explicit model override). Never use named agents or install agent files. If the runtime cannot set the requested model or cannot spawn agents, report that once and run the stage inline. Execute inline work one stage at a time in the CLI's returned order, reusing evidence already read. Never inspect PR tests before the planner is complete.
4. Before dispatching work, run `reviewkit stage begin R <stage>`. On refusal, do not run the stage. The coordinator owns begin/done/fail; workers follow stage instructions but omit those lifecycle commands, and never start another run. For a worker, give only its spec, not the coordinator's accumulated context. Never message it while running.
5. When a worker completes, check its promised outputs and run `reviewkit stage done R <stage>`. If work or validation fails, mark it with `reviewkit stage fail R <stage>` and report the blocker; never call it done. Retry only when the blocker is resolved. Run the same lifecycle around inline work. If a stage returns **pause for reviewer**, mark it done once its deliverable is ready and stop until the reviewer resumes; preserve the active run and any prepared app.
6. Return to `next`. Do not trim or finish early. The stage skill handles reviewer interaction and closeout. Pass `--post` only to the inline closeout skill; it still asks before posting.

An inline stage may ask for a reviewer decision. Wait for the answer and continue that stage. A subagent never asks the reviewer or files/posts anything: it records a blocker instead. On completion show the whole final report, not just its verdict.
