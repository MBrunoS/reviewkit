# Driven runs run PR code (#185)

Status: design for review. No code yet.

## The short answer

- **Revert check:** ReviewKit's launcher (`run drive`) runs it itself, in its throwaway worktree, with no agent involved. It is independent of everything else, needs nothing new, and is the core of "is it tested?". **Ship it first.**
- **Execute:** runs in its own agent session, at every level, with a wider permission profile that only that session gets. The launcher prepares the app worktree before the session and stops the app after it. The OS sandbox each host already has (Codex's `workspace-write`, Claude Code's bash sandbox) keeps writes out of the person's checkout.
- **Hand-off:** no agent in a driven run. The report already writes the manual checks and `checklist.md`, and the TUI already shows them and records results (`m`). The hand-off stage is skipped with a reason that says where the checks are. Starting the app for the person's manual checks is out of v1.
- **QA:** once execute runs, lift the four refusals. Nothing else blocks it.
- **Consent:** PR code runs for any review a person starts, outside CI, only in ReviewKit's own worktrees, under the existing `revertCheck` and `execute` settings. No new setting and no new prompt. The wizard and `reviewkit settings` say plainly that the review runs the PR's tests and app on this machine.

## Where things stand

### Why driven runs skip PR code

It was unfinished work, built on a safety rule made for a different mode.

- The old unattended mode (`review --headless`, `watch`, the GitHub Action) never ran PR code. That rule was about safety: an agent under `dontAsk` that a prompt-injected PR steers "could write anywhere the user can" (`scripts/review/bash-guard.ts:7-12`, #105). `HEADLESS_NO_PR_CODE` records it (`scripts/review/skip-reasons.ts:19`, `scripts/review/start-routing.ts:105-108`). The commit that first added it is older than this clone's history (it is shallow: 53 commits, from #126), so I could not find its original wording.
- `run drive` (#176, commit 8863913) reused that launcher, and `launched()` (`scripts/review/run-records.ts:303`) treats a driven run like a headless one. The reasons it recorded all say "yet":
  - `DRIVEN_NO_PR_CODE = 'a review ReviewKit runs does not run PR code yet'`, with the comment "a launched session runs no PR code yet (#161, #158)" (`skip-reasons.ts:21-22`).
  - `claimDrive`'s doc comment: "skips execute and hand-off, which a launched session can't do yet" (`scripts/review/run-lifecycle.ts:121-131`).
  - #161, in a comment: "Execute and hand-off stay skipped in driven runs until #158 settles how they run."
  - #158, open question: "Execute and hand-off run only in a session today. They need to run from ReviewKit with their human steps in the TUI, or this leaves a gap."
  - #173's commit message: "commits, ranges, uncommitted work, QA, execute and hand-off are not runnable until then."

So the skip was a placeholder. The safety point behind it is still real, but it is about **what the agent may run**, not about whether PR code runs at all.

### How these stages ran before #173

The person's interactive session coordinated the run (old `skills/review/SKILL.md`, `git show 05bf59f^:skills/review/SKILL.md`):

- **Revert check:** when a `work` or `submit` reply carried `revertCheck`, the session started its `command` in the background before plan. The audit later ran the same command in the foreground to join it (lines 64-66 of that file; `scripts/review/revert-job.ts:4-13`, `:183-186`). The person's own permission prompts decided whether that ran.
- **Execute:** the `review-execute` skill. The agent creates `git worktree add --detach ${TMPDIR}/reviewkit-app-<N> <head>`, follows the Running the app notes to install, migrate a throwaway database and start the app in the background, writes PIDs to `<ws>/app.pids`, probes with `curl` scripts in `<ws>/probes/`, then stops every PID (`skills/review-execute/SKILL.md:24-53`).
- **Hand-off:** the `review-handoff` skill asks the person to choose checklist, worktree, seeded or running. Then it runs `reviewkit prepare R --install` and maybe starts the app and seeds logins. It ends "pause for reviewer" (`skills/review-handoff/SKILL.md`). The early preparation choice was written to `preparation-choice.json` (old SKILL.md lines 58-62).

### What blocks each today

| What | Where | Behaviour |
| --- | --- | --- |
| Execute, hand-off | `run-lifecycle.ts:175-179` | `claimDrive` skips both with `DRIVEN_NO_PR_CODE` |
| Revert check | `revert-job.ts:32` | `revertOff` returns `DRIVEN_NO_PR_CODE` when `launched(run)` |
| Revert check | `scripts/review/revert-check.ts:123`, `:157-160` | refuses inside an agent session (`REVIEWKIT_HEADLESS_RUN`) and for any launched run |
| App worktree | `scripts/review/prepare.ts:93` | refuses launched runs |
| Every stage spec | `scripts/review/stage-spec.ts:185` | "do not execute PR code, including tests and the revert check" |
| Agent prompt | `scripts/review/headless.ts:143`, `:153`; `skills/review-pr/headless.md:24` | "Do not check out or execute PR code", "start no revert check" |
| Claude's Bash | `headless.ts:157-172`; `bash-guard.ts:43-46` | allows only listed `reviewkit` subcommands and read-only programs; refuses `&`, redirects and chains |
| Codex | `headless.ts:185-187` | `workspace-write`, network off, secrets kept out of the shell |
| QA | `run-lifecycle.ts:140-143`; `scripts/tui/source.ts:328-330`; `scripts/tui/start.ts:213`, `:222`; `scripts/tui/screens/StartWizard.tsx:277-279`; `scripts/review/run-start.ts:473` | refuses, or prints no "To run it" line |

## 1. Revert check: the launcher runs it

**Recommendation: yes. The launcher starts it and the agent only reads the result.**

What it needs is already in `revert-check.ts`, with no agent:

- It runs from the repository root and creates its own worktree in the system temp folder (`revert-check.ts:346`, `:477`). It installs dependencies with the detected package manager, with install scripts run (`:82-86`, `:479-480`). It picks runners from config files, imports or `package.json` (`docs/revert-check.md`, "Which tests it runs"). It needs **no test command from project config**; `.reviewkit/config.json` `revert.runners` is optional. Without `--database-url`, database tests come back `not-run`, which is honest.
- It drops `DATABASE_URL` from the environment (`:324-325`). It takes a lock and is safe to run twice: a second call waits for the live one or reuses a saved result (`revert-job.ts:9-13`, `:111-139`).
- **Time:** the docs say 1 to 3 minutes, mostly the install (`docs/revert-check.md`). The code sets **no timeout** on the install or the test runs (`revert-check.ts:360`, `:439`).

The change:

1. `revertOff` stops returning `DRIVEN_NO_PR_CODE` for driven runs (`revert-job.ts:32`). For a run claimed while a CI variable is set (`ciVariable`, `headless.ts:52-55`), it returns a new reason, `PR_CODE_NOT_IN_CI`. Headless drafts keep `HEADLESS_NO_PR_CODE`.
2. `driveRun` (`headless.ts:373-412`) calls `revertLaunchFor` right after `claimDrive`, at each stage boundary in `runStages`, and on each heartbeat. The heartbeat covers Deep's single session and a trivial claim the plan hasn't settled yet (`revert-job.ts:177`). When the reply says start, the launcher spawns `<cli> revert-check <run>` as a child process, with output to `revert-check.log`. It kills the child when the drive is aborted; the check removes its worktree on SIGTERM (`revert-check.ts:350-356`). A constant ceiling (say 15 minutes) kills a hung check, which then counts as unavailable evidence.
3. The child's environment drops what `agentLaunch` drops (GitHub tokens, `SSH_AUTH_SOCK`, plan tokens, `headless.ts:207-215`) and both hosts' API keys. The PR's tests have no reason to see them. Factor that list into one helper both use.
4. `revert-check <run>` is allowed for a launched run when called by the launcher. Inside an agent session (`REVIEWKIT_HEADLESS_RUN` set), it becomes **join-only**: it waits for the live check or prints the saved result, and never starts one. Otherwise it exits saying the launcher runs the check. That keeps PR code out of the reading sessions even if a prompt-injected agent tries to start it.
5. The audit spec (`stage-spec.ts:81-85`) gives launched runs the join command with no redirect, which the guard allows. Add `revert-check` to the Claude allowlist (`headless.ts:157`). `withRevertCheck` (`scripts/review/work.ts:464-471`) leaves `revertCheck` out of replies for launched runs: the launcher owns it. At Standard, `runStages` waits for the check before it launches the audit session, so the join returns at once. At Deep, the session's audit joins it. Set `BASH_MAX_TIMEOUT_MS` in the Claude launch environment so a join can wait about 10 minutes. The variable name is in the installed Claude Code 2.1.340, but I have not tested its effect.
6. Text: `stage-spec.ts:185` and `skills/review-pr/headless.md:24` stop saying "do not run the revert check". They say "the launcher runs it; read `revert-check.md`, joining with the spec's command if it is still running". `skills/review-audit/SKILL.md:17` already covers `revertCheck.run: false`.

The TUI already shows a running or saved check (`source.ts:368-389`), so it needs no change.

## 2. Execute: its own session, its own permissions

**What execute must run:** `git worktree add`, the notes' install, database and start commands, background processes, `curl`, maybe `psql`/`sqlite3`, and `kill`. These are arbitrary commands taken from `.reviewkit/project.md`, so no allowlist like `bash-guard.ts` can describe them.

**Where the notes come from:** the workspace's `project.md` is copied from the **person's checkout**, not the PR head (`scripts/review/start-plan.ts:265-269`, `scripts/review/start-workspace.ts:462`). A PR can't rewrite the start commands the agent follows. It can still change the code those commands run.

**Recommendation:**

1. **The launcher prepares the app; the agent only starts and probes it.** Before the execute session, the launcher runs the `prepare` logic as a function. It creates `<tmp>/reviewkit-app-<run>` and installs with install scripts off and Yarn's code-running settings refused (`prepare.ts:23-55`, `:103-142`). It does this outside any sandbox, so `.git/worktrees` can be written. The `prepare.ts:93` refusal stays for agent sessions only. Fix the path mismatch while doing it: the execute skill uses `reviewkit-app-<N>` (`skills/review-execute/SKILL.md:29`), while `prepare` and `stopApp` use `reviewkit-app-<run id>` (`prepare.ts:103`, `scripts/review/cleanup.ts:220`).
2. **Execute always gets a session of its own**, launched with `REVIEWKIT_HEADLESS_STAGE=execute` (`headless.ts:196`). Only that session gets the wider profile:
   - **Codex:** `--sandbox workspace-write` as now, plus `--add-dir <app worktree>` and `sandbox_workspace_write.network_access=true`, because the app listens on localhost and the probes need to reach it. The secret exclusions stay (`headless.ts:187`). Codex has no localhost-only network option that I know of.
   - **Claude:** drop the `headless-guard` hook for this session only. Turn on Claude Code's bash sandbox in `--settings` (`sandbox.enabled`, `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands: false`, `allowLocalBinding`, and fail if it is unavailable). Add `Edit(<app worktree>/**)` beside `Edit(./**)`, and allow `Bash`. These keys are in the installed Claude Code 2.1.340 bundle. **I have not tested** how they combine with `--print --permission-mode dontAsk`, whether loopback traffic passes the sandbox's network proxy, or whether `Edit` rules widen the sandbox's write area. A spike must settle that first.
   - **Both:** the session's cwd stays the workspace. Writes are allowed only in the workspace (`.review/…`, ReviewKit's own, git-excluded), the app worktree, the system temp folder and the state database folder. Nothing else in the checkout is writable. Strip `DATABASE_URL` and the GitHub tokens from the session's environment.
   - **If the host's sandbox isn't available** (for example, Linux without bubblewrap for Claude), skip execute with `EXECUTE_NO_SANDBOX`, naming the host. Don't fall back to running unsandboxed.
3. **The launcher cleans up.** After the execute session ends, however it ended, the launcher stops what `app.pids` lists (`stopPids`, as `stopApp` does, `cleanup.ts:212-215`). It leaves the worktree for the end-of-review trim.
4. **The text changes for this stage only.** The prompt line at `headless.ts:143` and the spec line at `stage-spec.ts:185` change for execute: run PR code only inside the prepared app worktree, as the notes say. The execute skill's isolation rules stay as they are.
5. **Deep is the hard part.** Deep runs in one session (`perStageSessions: false`, `scripts/review/profiles.ts:320`, `:356`), and its explain subagent may still be running at audit. I propose splitting Deep into three sessions in the launcher: plan, explain and audit, waiting for its explain subagent before it exits; then execute; then nearby and report. `work` in a launched Deep session would answer "the launcher runs execute" instead of claiming it. This costs one context reload at Deep. **Ship execute at Standard and QA first.** Until the split lands, Deep skips execute with a named reason.

`claimDrive` then stops skipping execute (`run-lifecycle.ts:175-179`). The existing gates still apply: the Running the app section (`NO_RUNNING_THE_APP`, `scripts/review/settings.ts:403-411`), the `execute` setting, Standard's on-demand rule (`EXECUTE_NOT_NEEDED`, `stage-spec.ts:75-79`) and the budget.

## 3. Hand-off: the TUI is the hand-off

**Recommendation: no agent session for the hand-off in a driven run.**

- At every level, the report stage already writes structured `manualChecks` and renders `checklist.md` (`docs/running-the-app.md`, first paragraph; `skills/review-handoff/SKILL.md`: "The report has already written structured manualChecks and rendered checklist.md").
- The TUI already has a Manual checks tab (Hand-off for QA). `m` records pass, fail or skip with a note (`scripts/tui/screens/ReportBrowser.tsx:55`, `:163-201`, `:572`). `reviewkit manual` does the same from a shell. `closeout` lists pending checks as tasks, and the run doesn't wait for them (`scripts/review/settle.ts:9-17`).
- The agent hand-off only added two things. It added missed checks, which the report stage can do itself. It also prepared an environment (worktree, seeded, running), which needs the person's choice and a pause. That doesn't fit a run that finishes on delivery: `prepare` refuses a run that isn't active (`prepare.ts:92`).

So `claimDrive` skips `handoff` with a new reason, `HANDOFF_IN_TUI`: "the manual checks are in the report: record them in the TUI (m) or with reviewkit manual". The run then finishes on delivery as it does today. That meets the V1 checklist's "ends with a hand-off checklist" and QA's "manual checklist". Starting the app for the person's own clicking (the "running" level) moves to Parked.

## 4. QA mode

QA's stages are plan, execute, report, hand-off and finish, at Standard or Deep (`profiles.ts:425-429`). Standard already runs one session per stage, so after step 2 only the refusals are left:

- `run-lifecycle.ts:140-143`: refuse only when execute can't run here (no sandbox, CI, or Deep before the split), naming why.
- `source.ts:328-330`: the same rule, so `R` offers a QA run.
- `start.ts:212-223` and `StartWizard.tsx:277-279`: drop `QA_NOT_YET`. The wizard's existing `qaProblem` (`start.ts:108-116`) still requires the Running the app section.
- `run-start.ts:473`: print "To run it: reviewkit run drive <run>" for QA too.
- `needsExecute` (`profiles.ts:432-438`): delete it, or keep it only to decide the "Deep needs the split" refusal.

## 5. Consent and trust: the v1 rule

**A driven run runs PR code when all of these hold:**

1. A person started it: from the TUI wizard, `R`, or `run start` and `run drive` in a terminal. Since the freeze nothing else starts reviews.
2. No CI variable is set (`ciVariable`). Reviews in CI are parked. This is a constant, not a setting.
3. The code runs only in ReviewKit's own worktrees in the system temp folder: the revert check's and the app's. Execute's agent is held there by the host's sandbox.
4. The existing switches allow it: `stages.revertCheck` and `stages.execute` in `reviewkit settings`, and for execute, a Running the app section in the person's own `.reviewkit/project.md`.

**Disclosure instead of a new prompt.** The wizard's summary, which already says which bill a review uses, gets one line: "Runs the PR's tests (and its app) on this machine, outside your checkout." `reviewkit settings` says the same next to the two switches.

I considered a one-time confirmation per repository, recorded in the state database. It is stronger, but it is new state and a new TUI step, and before #173 the revert check started on its own once the person's agent was allowed to run it. If the owner wants it, it fits in step 1 without changing the rest.

**What v1 does not protect against.** This should be written in `docs/running-the-app.md` under Safety:

- A malicious PR's install scripts and tests run in the revert check **unsandboxed**, as the person, with their network and read access to their whole home folder (SSH keys, cloud credentials). This is exactly what running `npm test` on a colleague's branch does.
- The app in execute is sandboxed on writes, but it can read most of the disk. On Codex it has the network.
- A Claude execute session inherits the agent's own API key in its environment, and so does the app it starts.
- Prompt injection through the app's responses or logs can steer the execute agent, within the sandbox.

**Is that acceptable?** Yes, for a tool you use on your own and your colleagues' PRs: it is the trust you already give their branches when you check them out and run them. It is not acceptable for drive-by PRs from strangers. Say so in the README.

## 6. What the skip reasons become

| Reason | After this change |
| --- | --- |
| `DRIVEN_NO_PR_CODE` | Never recorded again. Kept as a constant so `skipKind` still maps old rows to `headless` (`skip-reasons.ts:39`) |
| `HEADLESS_NO_PR_CODE`, `HEADLESS_PHASE_A` | Unchanged, for old headless drafts |
| new `PR_CODE_NOT_IN_CI` | Revert check and execute on a run driven in CI (kind `settings`) |
| new `EXECUTE_NO_SANDBOX` | Execute when the host's sandbox isn't available (kind `settings`) |
| new `HANDOFF_IN_TUI` | Hand-off on every driven run (kind `headless`) |

**Old runs still read as they did.** A skip reason is stored as text on the stage row and copied into `review.json`'s `coverage.skipped` (`scripts/review/report.ts:618`, `:629`). Old reports keep saying "a review ReviewKit runs does not run PR code yet", which was true when they ran. Nothing rewrites them, and no new run records that reason. Stage yield is frozen, and the new reasons fit its existing kinds.

## Implementation plan

Each step ships on its own, in this order.

1. **Revert check in driven runs.** Files: `scripts/review/revert-job.ts`, `scripts/review/headless.ts` (start, join and kill the child; the shared environment scrub; allowlist), `scripts/review/revert-check.ts` (launcher allowed, join-only in sessions), `scripts/review/work.ts`, `scripts/review/stage-spec.ts`, `scripts/review/skip-reasons.ts`, `skills/review-pr/headless.md`, `skills/review-audit/SKILL.md`, `docs/revert-check.md`, `docs/how-it-works.md:19`. Tests:
   - `revert-job.test.ts`: `revertOff` for a driven run, with and without CI.
   - `revert-check.test.ts`: join-only under `REVIEWKIT_HEADLESS_RUN`.
   - `bash-guard.test.ts`: the join command passes; with `> log` it is refused.
   - `headless.test.ts`: `runStages` waits for the check before audit at Standard.
   - `cli.test.ts` `describe('driving a review')`: a fixture with a `node:test` test file and no `package.json`, so nothing installs. The drive writes `revert-check.json`, and the fake audit sees it. Assert the check's environment has no `GH_TOKEN` (the same env-check trick as `agentEnv`).
2. **Hand-off becomes the TUI's.** Files: `scripts/review/run-lifecycle.ts:175-179` (skip handoff with `HANDOFF_IN_TUI`), `skip-reasons.ts`, `docs/running-the-app.md` (drop "Not runnable for now"). Tests: `cli.test.ts:856` expects the new reason, and `skip-reasons.test.ts` checks its kind.
3. **Spike: the execute sandbox.** No product code. Run a real `claude -p` and `codex exec` with the proposed flags on a toy app. Check that they start it, curl localhost, can't write in the checkout, and fail closed without a sandbox. Write the findings into this spec.
4. **Execute at Standard.** Files: `scripts/review/headless.ts` (`agentLaunch` execute profile; prepare before the session and stop after it), `scripts/review/prepare.ts` (export the preparation as a function; refuse only agent sessions), `run-lifecycle.ts` (stop skipping execute), `stage-spec.ts:185`, `skills/review-execute/SKILL.md` (use the launcher's worktree), `docs/running-the-app.md`, `docs/architecture.md:47`, `:145`. Tests:
   - `headless.test.ts`: execute args per host, no guard hook, the sandbox settings, `--add-dir`, network on only for execute.
   - `prepare.test.ts`: the function, and the refusal in sessions.
   - `cli.test.ts`: a fake agent that, pinned to `execute`, writes `app.pids` with a sleeping process. The launcher kills it and the stage completes.
5. **QA from the TUI and `R`.** Files: `run-lifecycle.ts:140-143`, `scripts/tui/source.ts:328-330`, `scripts/tui/start.ts:212-223`, `scripts/tui/screens/StartWizard.tsx:277-279`, `scripts/review/run-start.ts:473`, `scripts/review/profiles.ts:432-438`, `docs/testing-a-change.md`. Tests: `tests/unit/tui/start.test.ts:113`, `start-wizard.test.tsx:400` and `drive.test.ts:77` flip to "starts"; one `cli.test.ts` QA drive reaches a QA report.
6. **Deep's execute split.** Files: `headless.ts` (`runStages`), `scripts/review/work.ts` (a launched Deep session doesn't claim execute), `skills/review-pr/headless.md`. Tests: `headless.test.ts`, with the session order for Deep.
7. **Disclosure and docs.** The wizard summary line, the `reviewkit settings` text, and the README level table. Tick V1.md's blocker.

## Risks and open questions

- **Claude's sandbox under `--print`/`dontAsk`** is the main unknown (step 3). If it can't run a localhost app headless, Claude execute stays skipped with `EXECUTE_NO_SANDBOX` while Codex runs it. Is that acceptable for v1?
- **Codex execute has full network.** Accept, or keep execute off on Codex?
- **Apps that need Docker or a system database** may not start inside either sandbox. Execute then comes back inconclusive. That is honest, but it may disappoint on real repositories.
- **Fork PRs:** should v1 refuse PR code when the PR's head is in another repository? Run start doesn't fetch that field today (no `isCrossRepository` in `scripts/review`). I recommend not in v1: a README warning is enough.
- **Uncommitted work and execute:** `prepare` checks out `run.head`, which may not hold uncommitted changes. Not verified; QA on uncommitted work may need to be refused for now.
- **A stronger consent gate:** per-repository acknowledgement in the state database, if the owner wants more than disclosure.
- **Revert check without a timeout** today: the launcher's ceiling is new behaviour. Pick the constant.
