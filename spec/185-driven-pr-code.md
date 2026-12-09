# Driven runs run PR code (#185)

Status: design for review. No code yet.

## The short answer

- **Revert check:** `run drive` runs it itself, with no agent, before the sessions that need it. It is independent of everything else and is the core of "is it tested?". **Ship it first.**
- **Execute:** at Standard (and QA), in its own agent session with a wider permission profile, inside the host's OS sandbox. The launcher prepares the app beforehand and stops it afterwards. Deep skips execute in v1.
- **Hand-off:** no agent. The report already writes the manual checks and the TUI already records them, so the launcher records the hand-off as done.
- **QA:** once execute runs at Standard, lift the four refusals.
- **Consent:** the owner decides between a disclosure line (A) and a one-time acknowledgement per repository (B). Either way: no new setting, never in CI.

## Where things stand

**The skip was unfinished work, built on a safety rule made for a different mode.** The old unattended mode (`review --headless`, `watch`, the GitHub Action) never ran PR code. That rule was about safety: an agent under `dontAsk` that a prompt-injected PR steers "could write anywhere the user can" (`scripts/review/bash-guard.ts:7-12`, #105). `HEADLESS_NO_PR_CODE` records it (`skip-reasons.ts:19`, `start-routing.ts:105-108`). This clone is shallow (53 commits, from #126), so I couldn't find the commit that first added it.

`run drive` (#176, commit 8863913) reused that launcher, and `launched()` (`run-records.ts:303`) treats a driven run like a headless one. The reasons it recorded all say "yet":
- "a review ReviewKit runs does not run PR code yet" (`skip-reasons.ts:21-22`).
- "which a launched session can't do yet" (`claimDrive`'s doc comment, `run-lifecycle.ts:121-131`).
- #161, in a comment: "Execute and hand-off stay skipped in driven runs until #158 settles how they run."
- #158, open question: "Execute and hand-off run only in a session today."

**Before #173**, the person's session started the revert check in the background from `work`'s `revertCheck` field, and the audit joined it (`git show 05bf59f^:skills/review/SKILL.md`, lines 64-66). For execute, the session created `reviewkit-app-<N>`, followed the notes, wrote `app.pids` and probed with `curl` (`skills/review-execute/SKILL.md:24-53`). For the hand-off, it offered preparation levels and paused (`skills/review-handoff/SKILL.md`). The person's own permission prompts approved each command.

**What blocks each today:**

| What | Where |
| --- | --- |
| Execute, hand-off | `run-lifecycle.ts:175-179`: skipped with `DRIVEN_NO_PR_CODE` |
| Revert check | `revert-job.ts:32` (`revertOff`); `revert-check.ts:123`, `:157-160` |
| App worktree | `prepare.ts:93` refuses launched runs |
| Instructions | `stage-spec.ts:185`; `headless.ts:143`, `:153`; `skills/review-pr/headless.md:24`; `skills/review-audit/SKILL.md:17` ("In headless mode, never run PR code") |
| Claude's Bash | `headless.ts:157-172`, `bash-guard.ts:43-46`: listed subcommands only; no `&`, redirect or chain |
| Codex | `headless.ts:185-187`: `workspace-write`, network off, secrets kept out of the shell |
| QA | `run-lifecycle.ts:140-143`, `tui/source.ts:328-330`, `tui/start.ts:213`, `:222`, `StartWizard.tsx:277-279`, `run-start.ts:473` |

## 1. Revert check: the launcher runs it

**Recommendation: the launcher runs it.** No agent starts or joins it.

**What it needs, all already in `revert-check.ts`:**
- It creates its own temp worktree (`:346`, `:477`) and installs with install scripts on (`:82-86`, `:479-480`).
- It finds runners itself. **No test command from project config is needed** (`docs/revert-check.md`).
- It drops `DATABASE_URL` (`:324-325`), so database tests come back `not-run`.
- It is lock-protected and safe to rerun (`revert-job.ts:9-13`).
- **Time:** the docs say 1 to 3 minutes, mostly the install. There is no timeout in the code.

**When it runs:**
- **Standard:** the launcher starts it right after `claimDrive`, so it runs beside the explain and plan session. `runStages` waits for it before it launches the audit session.
- **Deep:** the launcher runs it before the single session starts, which costs 1 to 3 minutes of wall time. A trivial candidate gets the check anyway: the cost is one check, and the audit may be skipped.
- **Withdrawn:** `work` stops offering `revertCheck` to launched runs (`work.ts:464-471`). The audit spec (`stage-spec.ts:81-85`) says the result is already in `revert-check.md`, or why there is none. `stage-spec.ts:185`, `headless.md:24` and `review-audit/SKILL.md:17` change to match.

**Killing it safely.** The check runs its install and tests with `spawnSync` (`:360`, `:439`), so its SIGTERM handler (`:350-356`) can't run while a step blocks, and grandchildren would survive. So the launcher:
- spawns the check **detached**, in its own process group;
- on the ceiling or an abort, **SIGKILLs the whole group**;
- removes the worktree itself, using the `worktree:` line the check prints (`:476`), or leaves it to `cleanup`/`purge`, which recognise `reviewkit-revert-` (`cleanup.ts:109`, `purge.ts:46`).

The ceiling is a constant, **15 minutes**. That covers a cold install of a typical app. A large monorepo's cold install can come close, and on the ceiling the result is unavailable evidence, not a failure. Pick the constant after the first real runs.

**Who may run it.** The CLI can't reliably tell a launcher from an agent: a Codex agent can set or unset any environment variable. So identity is not the boundary:
- Claude agents can't call `revert-check` at all: it isn't in the allowlist (`headless.ts:157`).
- A Codex agent could run the PR's tests directly anyway. Its sandbox (no network, limited writes) is what contains it.
- `revert-check.ts:157-160` stops refusing launched runs. The `REVIEWKIT_HEADLESS_RUN` refusal (`:123`) stays, to catch accidents only.

**Not in CI.** The launcher decides this at run time, from its own environment (`ciVariable`, `headless.ts:52-55`). `revertOff` and the TUI's `revertOf` (`source.ts:368`) are pure over the run and don't decide it. In CI the launcher records the reason `PR_CODE_NOT_IN_CI` in the workspace result, and execute is skipped with the same reason.

**The child's environment** drops what `agentLaunch` drops (`headless.ts:207-215`), both hosts' API keys, and every variable matching Codex's exclusion pattern `*API_KEY`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*` (`headless.ts:187`). Today Claude sessions keep generic secrets: `cli.test.ts:702`, `:850` expect `SERVICE_PASSWORD` and the like to be present. One helper should apply this to the revert check and to execute sessions on both hosts.

## 2. Execute at Standard

**What it runs:** the notes' install, database and start commands, background processes, `curl`, and `kill`. These are arbitrary commands, so a `bash-guard`-style allowlist can't describe them. The commands themselves come from the **person's checkout**, not from the PR (`start-plan.ts:265-269`, `start-workspace.ts:462`). The code they run is the PR's.

**Recommendation:**

1. **The launcher prepares the app.** Before the session, it creates `<tmp>/reviewkit-app-<run>`, the path `prepare` already uses (`prepare.ts:103`), outside any sandbox. Today `prepare` installs with scripts off (`prepare.ts:41`), so native builds and generated code would be missing, and a reinstall inside the sandbox would need the registry. So the launcher installs **with scripts on**, as the revert check already does (`revertInstall`). This exposes nothing the revert check doesn't already. The `prepare.ts:93` refusal stays for agent sessions.

   On the path: the execute skill uses `reviewkit-app-<N>` (`SKILL.md:29`). `stopApp` removes both that one (`cleanup.ts:228-232`) and the per-run one (`:220-224`), so cleanup works either way. The skill should still switch to the launcher's path.

2. **Execute gets its own session**, pinned with `REVIEWKIT_HEADLESS_STAGE=execute`, and only that session gets the wider profile. Its cwd stays the workspace, and nothing else in the checkout is writable.
   - **Codex:** `workspace-write`, `--add-dir <app worktree>`, network on so it can reach the localhost listener.
   - **Claude:** no `headless-guard` hook. Claude Code's bash sandbox on (`sandbox.enabled`, `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands: false`), with writes allowed in the app worktree. These keys are in the installed Claude Code 2.1.340, but they are untested here; see the spike.
   - **No sandbox, no execute:** where the host's sandbox is unavailable, execute is skipped with `EXECUTE_NO_SANDBOX`, never run unsandboxed.

3. **The launcher owns the processes.** It spawns each agent session in its own process group, and when the session ends it signals that group. That catches every process the session started that didn't call `setsid`.
   - **The `stopPids` bug, which exists today without #185:** `stopPids` (`cleanup.ts:187-200`) accepts pid 1 and signals `-pid` first. PR code that writes `1` into `app.pids`, which is in the writable workspace, makes ReviewKit signal every process the user owns.
   - **The fix:** refuse pid ≤ 1, ReviewKit's own pid and its group. Honour a listed pid only if it is in the session's process group. Ship this in step 1, whatever else happens.
   - **What escapes:** a daemon that calls `setsid` (for example `docker compose up -d`). It is listed as unprotected.

4. **Deep skips execute** with `EXECUTE_NOT_AT_DEEP` ("execute runs at Standard in v1"). Deep's single session (`profiles.ts:320`, `:356`) would need splitting into three sessions; that goes to Parked.

**The spike (step 3), in this order**, so a "no" on the first question is found first:
1. **On Linux, does Claude's bubblewrap sandbox give each Bash call its own network or PID namespace, or kill a call's children when it exits?** If it does, a background server doesn't survive to the next call, `curl` can't reach it, and pids mean nothing to the launcher. **If the answer is no-go, Claude execute falls back to being skipped (`EXECUTE_NO_SANDBOX`) and v1 executes on Codex only.** The owner decides whether that is acceptable.
2. `autoAllowBashIfSandboxed` under `--print --permission-mode dontAsk`.
3. How to widen the sandbox's write area to the app worktree and the database folder.
4. Failing closed without a sandbox, and detecting that in advance on both hosts.
5. Codex `workspace-write` with network on and a localhost listener.
6. Codex's default command timeout, against a server left running.
7. Whether the notes' own commands need the registry inside either sandbox.

## 3. Hand-off: the launcher records it done

- **Where the checks already are:** the report stage writes `manualChecks` and renders `checklist.md` (`report.ts:425`, `:688`). `check-report.ts:434-435` refuses a report whose checks have no `checklist.md`.
- **The TUI already records results:** its Manual checks / Hand-off tab records them with `m` (`ReportBrowser.tsx:55`, `:572`), `reviewkit manual` does the same from a shell, and `closeout` lists pending checks (`settle.ts:9-17`).

**Recommendation:** after the report, the launcher begins and completes `handoff` with its own lease (`stageStep` begin, then done; done needs only a running stage, `runs.ts:100-102`). A report with checks already guarantees `checklist.md`; a report with none needs no checklist, as the skill's "no remaining checks" case does.

Recording it as done fits how the rest reads it:
- `finish` needs `handoff` done or skipped (`runs.ts:37`).
- Delivery then settles the run (`finish-refusal.ts:89-90`).
- The report's "Skipped:" line (`report.ts:629`) stays clean.
- The TUI's delivery time uses the hand-off's end (`source.ts:346-350`).
- No pending "Hand-off" line is written, so finish has nothing to rewrite (`run-finish.ts:139-140`).
- In stage yield it shows as a stage done in seconds with no tokens. The freeze leaves that tool alone.

Starting an app for the person's own clicking (the "running" level) goes to Parked.

## 4. QA mode

QA has `followsStageSettings: false` (`profiles.ts:424-427`). It always runs execute and the hand-off, **whatever the `execute` setting says**; only the Running the app section gates it (`start.ts:108-116`).

At Standard, once step 4 ships, only the refusals block it:
- `run-lifecycle.ts:140-143` and `tui/source.ts:328-330`: refuse only at Deep, in CI or without a sandbox, and say which.
- `tui/start.ts:212-223` and `StartWizard.tsx:277-279`: drop `QA_NOT_YET`.
- `run-start.ts:473`: print the "To run it" line for QA too.
- `needsExecute` (`profiles.ts:432-438`): keep it only for the Deep refusal.

Uncommitted work is snapshotted into a commit (`run-start.ts:18`, `start-workspace.ts:169`), so `prepare` checking out `run.head` should work. Confirm it with one test.

## 5. Consent and trust

**What flips.** The defaults are `revertCheck: true` and `execute: true` (`settings.ts:155`). So with this change, every existing user's next driven review runs the PR's install scripts and tests unsandboxed, and at Standard its app.

**The fixed rule, either way:**
- PR code runs only for a review a person started (wizard, `R`, or `run start` plus `run drive`).
- Never in CI.
- Under the existing switches: `revertCheck` and `execute`. For QA, only the Running the app section gates it.

**The owner's decision:**
- **(A) Disclosure only.** `run start`, `run drive` and the wizard print one line: "This review runs the PR's tests (and its app) on this machine." This matches how the revert check started before #173, once the person's agent was allowed to run it.
- **(B) A one-time acknowledgement per repository.** The first driven review in a repository asks once, in the wizard or `run start`. Without it, the revert check and execute are skipped with a reason that says how to give it. It is stored as a timestamp on the `repos` row in the state database (`db.ts:34-38`), which is state, not a setting, but needs a schema migration.

**My recommendation is B**, because existing users flip silently under A. This is the owner's call.

**What v1 does not protect against:**
- **The revert check is not sandboxed.** Its worktree is only its working directory. The PR's install scripts and tests run as the person, so they can:
  - write the person's checkout, its `.git/hooks`, their shell profiles and the state database;
  - read the whole home folder, including `~/.ssh`, `~/.config/gh/hosts.yml` (gh's token), `~/.claude/.credentials.json` and `~/.codex/auth.json`;
  - use the network.

  Dropping `GH_TOKEN` from the environment doesn't remove gh's token on disk.
- **The app in execute** can read the same files. On Codex, with network on, it can use them.
- **The state database folder is writable by execute,** because the agent records stages there (`headless.ts:185`). PR code can rewrite every repository's rows.
- **Daemons that call `setsid`** escape the launcher's process-group cleanup.
- **A Claude execute session keeps the agent's API key** in its environment, so the app it starts inherits it.
- **Prompt injection** through the app's responses can steer the execute agent, within the sandbox.

**Is that acceptable?** Yes, for your own and your colleagues' PRs: it is the trust you already give a branch you check out and test. It is not acceptable for strangers' PRs. The README and `docs/running-the-app.md` should say so.

## 6. What the skip reasons become

| Reason | After this change |
| --- | --- |
| `DRIVEN_NO_PR_CODE` | Never recorded again. Kept so `skipKind` maps old rows (`skip-reasons.ts:39`), and so the TUI can read old runs (below) |
| `HEADLESS_NO_PR_CODE`, `HEADLESS_PHASE_A` | Unchanged, for old headless drafts |
| new `PR_CODE_NOT_IN_CI`, `EXECUTE_NO_SANDBOX`, `EXECUTE_NOT_AT_DEEP` | Kind `settings` |

**Old runs.** Stored reasons are text on the stage rows and in `review.json` (`report.ts:618`, `:629`), so old reports read as they did. But the TUI's revert line is recomputed live (`revertOf` calls `revertOff`, `source.ts:368-389`). Once `revertOff` stops returning `DRIVEN_NO_PR_CODE`, an old driven run would show "not run: no result in the workspace". So `revertOf` shows `DRIVEN_NO_PR_CODE` for any run whose execute or hand-off row recorded that reason.

## Implementation plan

1. **Revert check in driven runs, and the `stopPids` fix.**
   - Files: `revert-job.ts`, `headless.ts` (start, wait, process-group kill, ceiling, environment helper), `revert-check.ts:157-160`, `work.ts`, `stage-spec.ts`, `skip-reasons.ts`, `tui/source.ts` (old runs), `cleanup.ts` (`stopPids`), `skills/review-pr/headless.md`, `skills/review-audit/SKILL.md`, `docs/revert-check.md`.
   - Tests:
     - `revert-job.test.ts`: a driven run is no longer off.
     - `headless.test.ts`: the audit session waits for the check; at Deep the check comes before the session; a hung fake check with a grandchild is killed, group and all, at a test-sized ceiling.
     - `cli.test.ts` `driving a review`: a `node:test` fixture with no `package.json` writes `revert-check.json`; the check's environment has none of the GitHub, API-key or `SERVICE_*` secrets.
     - `source.test.ts`: an old driven run still shows `DRIVEN_NO_PR_CODE`.
     - A cleanup test: an `app.pids` file holding `1`, `0`, ReviewKit's own pid or a stranger's pid signals nothing.
2. **The hand-off is recorded done.**
   - Files: `run-lifecycle.ts:175-179`, `headless.ts` (after the report).
   - Tests: `cli.test.ts:856` (no `handoff` in `coverage.skipped`; the hand-off is done), and the same with and without manual checks.
3. **Spike: the execute sandbox** (questions above). Write the findings into this spec. No product code.
4. **Execute at Standard.**
   - Files: `headless.ts` (execute profile; prepare, install with scripts on and stop around the session), `prepare.ts`, `run-lifecycle.ts`, `stage-spec.ts:185`, `skills/review-execute/SKILL.md`, `docs/running-the-app.md`, `docs/architecture.md:47`, `:145`.
   - Tests:
     - `headless.test.ts`: Codex execute args (`--add-dir`, network on only for execute), Claude execute settings (sandbox on, no guard), and the generic-secret scrub on both hosts.
     - `cli.test.ts`: a fake execute session leaves a sleeping child, and the launcher kills it; a forged `app.pids` is ignored; Deep records `EXECUTE_NOT_AT_DEEP`.
5. **QA from the TUI and `R`, at Standard.**
   - Files: as in section 4, plus `docs/testing-a-change.md`.
   - Tests: `tui/start.test.ts:113`, `start-wizard.test.tsx:400` and `drive.test.ts:77` flip; one `cli.test.ts` QA drive reaches a QA report; one uncommitted-work QA drive.
6. **Consent (A or B), the disclosure text, the README level table, and ticking V1.md's blocker.** If the owner picks B, it lands before step 1 is released.

## Parked

- Deep's execute: splitting the single session into plan, explain and audit; then execute; then nearby and report.
- An agent hand-off that starts the app for the person's manual checks.
- Refusing PR code from forks (run start doesn't fetch `isCrossRepository` today).

## Risks and open questions

- **If spike question 1 is a no,** Claude execute is skipped and v1 executes on Codex only. Is that acceptable?
- **Codex execute has full network.** Accept it, or keep execute off on Codex?
- **Apps that need Docker or a system database** may not start inside a sandbox. Execute then comes back inconclusive.
- **The consent choice (A or B)** and the 15-minute ceiling are the owner's to pick.
