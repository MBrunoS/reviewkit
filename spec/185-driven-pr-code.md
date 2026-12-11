# Driven runs run PR code (#185)

Status: design for review. No code yet.

## The short answer

- **Revert check:** `run drive` runs it itself, with no agent, before the sessions that need it. It is independent of everything else and is the core of "is it tested?". **Ship it first.**
- **Execute:** at Standard (and QA), in its own agent session with a wider permission profile, inside the host's OS sandbox. The launcher prepares the app beforehand and stops it afterwards. Deep skips execute in v1.
- **Hand-off:** no agent. The report already writes the manual checks and the TUI already records them, so the launcher records the hand-off as done.
- **QA:** once execute runs at Standard, lift the four refusals.
- **Consent:** the owner decides between a disclosure line (A) and a one-time acknowledgement per repository (B). Either way: no new setting, never in CI.

## Where things stand

**The skip was unfinished work, built on a safety rule made for a different mode.** The old unattended mode never ran PR code, for safety: an agent under `dontAsk` that a prompt-injected PR steers "could write anywhere the user can" (`bash-guard.ts:7-12`, #105; `HEADLESS_NO_PR_CODE`, `skip-reasons.ts:19`). `run drive` (#176) reused that launcher through `launched()` (`run-records.ts:303`). Every reason it recorded says "yet": `skip-reasons.ts:21-22`, `run-lifecycle.ts:121-131`, and #161's comment "until #158 settles how they run". The clone is shallow (from #126), so I couldn't find the commit that first added the headless rule.

**Before #173**, the person's session ran all three, and their own permission prompts approved each command:
- the revert check, started in the background from `work`'s `revertCheck` field (`git show 05bf59f^:skills/review/SKILL.md`, lines 64-66);
- execute, following `skills/review-execute/SKILL.md:24-53`;
- the hand-off, following `skills/review-handoff/SKILL.md`.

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

**Who may run it.** The CLI can't reliably tell a launcher from an agent: a Codex agent can set any environment variable. So identity is not the boundary:
- Claude agents can't call `revert-check`: it isn't in their allowlist (`headless.ts:157`).
- A Codex agent is contained by its sandbox, and could run the tests directly anyway.
- `revert-check.ts:157-160` stops refusing launched runs. The `REVIEWKIT_HEADLESS_RUN` refusal (`:123`) stays, to catch accidents only.

**Not in CI.** The launcher decides this at run time, from its own environment (`ciVariable`, `headless.ts:52-55`). `revertOff` and the TUI's `revertOf` (`source.ts:368`) are pure over the run and don't decide it. In CI the launcher records the reason `PR_CODE_NOT_IN_CI` in the workspace result, and execute is skipped with the same reason.

**The child's environment** drops what `agentLaunch` drops (`headless.ts:207-215`), both hosts' API keys, and every variable matching Codex's exclusion pattern `*API_KEY`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*` (`headless.ts:187`). Today Claude sessions keep generic secrets: `cli.test.ts:702`, `:850` expect `SERVICE_PASSWORD` and the like to be present. One helper should apply this to the revert check and to execute sessions on both hosts.

## 2. Execute at Standard

**What it runs:** the notes' install, database and start commands, background processes, `curl`, and `kill`. These are arbitrary commands, so a `bash-guard`-style allowlist can't describe them. The commands themselves come from the **person's checkout**, not from the PR (`start-plan.ts:265-269`, `start-workspace.ts:462`). The code they run is the PR's.

**Recommendation:**

1. **The launcher prepares the app.** Before the session, it creates `<tmp>/reviewkit-app-<run>`, the path `prepare` already uses (`prepare.ts:103`), outside any sandbox. The `prepare.ts:93` refusal stays for agent sessions.

   Today `prepare` installs with scripts off (`prepare.ts:41`), so native builds and generated code would be missing, and a reinstall inside the sandbox would need the registry. **Recommendation: the launcher installs with scripts on** (`revertInstall`).
   - When the revert check ran on the same head, this adds no new exposure.
   - It **does** run new unsandboxed PR code when no revert check ran: QA (no audit), uncommitted work (`UNCOMMITTED_REVERT`), and `revertCheck` off in settings. That is listed in §5.
   - The alternative is scripts off in those cases, which leaves QA, the main user of execute, inconclusive on any app with native dependencies.
   - `revertInstall` skips prepare's Yarn `yarnPath`/`plugins` refusal (`prepare.ts:24-30`). With scripts on that refusal adds nothing, since install scripts are already arbitrary code. It only matters with scripts off.

   On the path: the execute skill uses `reviewkit-app-<N>` (`SKILL.md:29`). `stopApp` removes both that one (`cleanup.ts:228-232`) and the per-run one (`:220-224`), so cleanup works either way. The skill should still switch to the launcher's path.

2. **Execute gets its own session**, pinned with `REVIEWKIT_HEADLESS_STAGE=execute`, and only that session gets the wider profile. Its cwd stays the workspace, and nothing else in the checkout is writable.
   - **Codex:** `workspace-write`, `--add-dir <app worktree>`, network on so it can reach the localhost listener.
   - **Claude:** no `headless-guard` hook. Claude Code's bash sandbox on (`sandbox.enabled`, `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands: false`), with writes allowed in the app worktree. These keys are in the installed Claude Code 2.1.340, but they are untested here; see the spike.
   - **No sandbox, no execute:** where the host's sandbox is unavailable, execute is skipped with `EXECUTE_NO_SANDBOX`, never run unsandboxed.

3. **The launcher owns the processes.** It spawns each agent session in its own process group, and when the session ends it signals that group. That catches every process the session started that didn't call `setsid`.
   - **The `stopPids` bug, which exists today without #185:** `stopPids` (`cleanup.ts:187-200`) accepts pid 1 and signals `-pid` first. PR code that writes `1` into `app.pids`, which is in the writable workspace, makes ReviewKit signal every process the user owns.
   - **The fix, in two parts. Ship it in step 1, whatever else happens.**
     - *In `stopPids` everywhere:* refuse pid ≤ 1 and ReviewKit's own pid and group. The other callers have no session group to check against: `stopApp` (`cleanup.ts:215`), the sweep (`:379`) and purge (`purge.ts:123`). So there, a forged pid of another process the user owns still passes.
     - *In the launcher:* at session end it signals the session's process group and then **deletes `app.pids`**. A driven run's `app.pids` never outlives its session, so the global callers only ever read pids left by older interactive runs.
   - **What escapes:** a daemon that calls `setsid` (for example `docker compose up -d`). It survives the group kill, and it could write a forged `app.pids` that a later cleanup honours. Both are listed as unprotected.
   - **This relies on the host keeping its commands in the session's process group.** If Claude Code or Codex start each command in its own group or session, the group kill catches nothing. Spike question 2 tests this.

4. **Deep skips execute** with `EXECUTE_NOT_AT_DEEP` ("execute runs at Standard in v1"). Deep's single session (`profiles.ts:320`, `:356`) would need splitting into three sessions; that goes to Parked.

**The spike (step 3), in this order**, so a "no" on the first question is found first:
1. **On Linux, does Claude's bubblewrap sandbox give each Bash call its own network or PID namespace, or kill a call's children when it exits?** If it does, a background server doesn't survive to the next call, `curl` can't reach it, and pids mean nothing to the launcher. **If the answer is no-go, Claude execute falls back to being skipped (`EXECUTE_NO_SANDBOX`) and v1 executes on Codex only.** The owner decides whether that is acceptable.
2. **Process groups, on both hosts:** do the commands a host runs stay in the session's process group, or does each get its own group or session? If they get their own, the launcher has to find the processes another way (for example by their cwd being in the app worktree), or execute is skipped.
3. `autoAllowBashIfSandboxed` under `--print --permission-mode dontAsk`.
4. How to widen the sandbox's write area to the app worktree and the database folder.
5. Failing closed without a sandbox, and detecting that in advance on both hosts.
6. Codex `workspace-write` with network on and a localhost listener.
7. Codex's default command timeout, against a server left running.
8. Whether the notes' own commands need the registry inside either sandbox.

## 3. Hand-off: the launcher records it done

- **Where the checks already are:** the report stage writes `manualChecks` and renders `checklist.md` (`report.ts:425`, `:688`). `check-report.ts:434-435` refuses a report whose checks have no `checklist.md`.
- **The TUI already records results:** its Manual checks / Hand-off tab records them with `m` (`ReportBrowser.tsx:55`, `:572`), `reviewkit manual` does the same from a shell, and `closeout` lists pending checks (`settle.ts:9-17`).

**Recommendation:** after the report, the launcher begins and completes `handoff` with its own lease (`stageStep` begin, then done; done needs only a running stage, `runs.ts:100-102`). A report with checks already guarantees `checklist.md`; a report with none needs no checklist, as the skill's "no remaining checks" case does.

**On every path to `releaseDrive`.** A re-drive after the launcher died past the report skips `runStages` (`headless.ts:390`) and goes straight to `releaseDrive` and settling. So the hand-off is recorded in `driveRun`, right before `releaseDrive` (`:399`), not at the end of `runStages`. `claimDrive` no longer skips it.

**How waiting checks still show** without the skill's `**Hand-off:** pending, <n> checks` header line:
- The code review's report has a `## Check manually` section with the count (`report.ts:340`). The QA header has "Manual checks: n (… pending or skipped)" (`testing-report.ts:78`).
- `closeout` prints "Waiting for you: 1 manual check (M2) …" (`delivery.ts:111-126`). `run drive` should print that same line after its result.
- The TUI shows them on the report's Manual checks / Hand-off tab. Whether Home flags runs with pending checks is unverified, and isn't added.

This fits how the rest reads it:
- `finish` and delivery accept a done hand-off (`runs.ts:37`, `finish-refusal.ts:89-90`).
- The report's "Skipped:" line stays clean (`report.ts:629`).
- The TUI's delivery time uses the hand-off's end (`source.ts:346-350`).
- Finish has no pending line to rewrite (`run-finish.ts:139-140`).
- Stage yield shows a stage done in seconds with no tokens.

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
- **(B) A one-time acknowledgement per repository.** The first driven review in a repository asks once.
  - **Where it asks:** in the wizard and in `run start`. For runs started before the upgrade and resumed later, `R` asks before it drives, and `run drive` asks when stdin is a terminal.
  - **Without it:** the revert check and execute are skipped with `PR_CODE_NOT_ACKNOWLEDGED`, a reason that says how to give it. This also covers a non-interactive `run drive`.
  - **Where it is stored:** in `pr-code.json` in the config folder, keyed by the repository's `repoKey` (its `origin`), not on the `repos` row. Codex sessions get the state database's folder as a writable `--add-dir`, so a prompt-injected session could set a column there, and a repo row's key can be rewritten. No driven session can write the config folder or the repository's git config. That is state, not a setting, and needs no migration.

**My recommendation is B**, because existing users flip silently under A. This is the owner's call.

**What v1 does not protect against:**
- **The revert check is not sandboxed.** Its worktree is only its working directory. The PR's install scripts and tests run as the person, so they can:
  - write the person's checkout, its `.git/hooks`, their shell profiles and the state database;
  - read the whole home folder, including `~/.ssh`, `~/.config/gh/hosts.yml` (gh's token), `~/.claude/.credentials.json` and `~/.codex/auth.json`;
  - use the network.

  Dropping `GH_TOKEN` from the environment doesn't remove gh's token on disk.
- **At Standard the revert check runs beside the explain and plan session.** Its install scripts could rewrite `plan.md` or the inputs (`.review/…` inside the checkout) while the agent reads them. A Codex reading session can write `/tmp`, and so the live revert worktree. It can already forge workspace files, so that part is not new.
- **The launcher's app install runs install scripts unsandboxed even when no revert check ran:** QA, uncommitted work, and `revertCheck` off.
- **The app in execute** can read the same files. On Codex, with network on, it can use them.
- **The state database folder is writable by execute,** because the agent records stages there (`headless.ts:185`). PR code can rewrite every repository's rows.
- **The acknowledgement is only as safe as the config folder.** A review session can't write it (but see: the execute session has a free shell), and PR code the person allowed runs as them and can: a check allowed in one repository could allow every other repository, as it could already edit `settings.json` or shell profiles. A data folder set inside the config folder (`REVIEWKIT_DATA_DIR`) would also hand it to Codex sessions.
- **A `run drive` killed outright (SIGKILL, OOM)** can't stop its sessions or its check. The next `run drive` waits for a check left running up to the ceiling from its start, then kills it; an agent session it left runs on past its lease until it ends by itself.
- **Daemons that call `setsid`** escape the launcher's process-group cleanup, and could leave a forged `app.pids` behind for a later `cleanup` or `purge` to honour.
- **A Claude execute session keeps the agent's API key** in its environment, so the app it starts inherits it.
- **Prompt injection** through the app's responses can steer the execute agent, within the sandbox.

**Is that acceptable?** Yes, for your own and your colleagues' PRs: it is the trust you already give a branch you check out and test. It is not acceptable for strangers' PRs. The README and `docs/running-the-app.md` should say so.

## 6. What the skip reasons become

| Reason | After this change |
| --- | --- |
| `DRIVEN_NO_PR_CODE` | Never recorded again. Kept so `skipKind` maps old rows (`skip-reasons.ts:39`), and so the TUI can read old runs (below) |
| `HEADLESS_NO_PR_CODE`, `HEADLESS_PHASE_A` | Unchanged, for old headless drafts |
| new `PR_CODE_NOT_IN_CI`, `EXECUTE_NO_SANDBOX`, `EXECUTE_NOT_AT_DEEP` | Kind `settings` |
| new `PR_CODE_NOT_ACKNOWLEDGED` (option B only) | Kind `settings`: the revert check and execute, until the repository is acknowledged |

**Old runs.** Stored reasons are text on the stage rows and in `review.json` (`report.ts:618`, `:629`), so old reports read as they did. But the TUI's revert line is recomputed live (`revertOf` calls `revertOff`, `source.ts:368-389`). Once `revertOff` stops returning `DRIVEN_NO_PR_CODE`, an old driven run would show "not run: no result in the workspace". So `revertOf` shows `DRIVEN_NO_PR_CODE` for any run whose execute or hand-off row recorded that reason.

## Implementation plan

1. **Revert check in driven runs, the consent gate, and the `stopPids` fix.** Whichever consent option the owner picks ships in this step, because this is the first step that runs PR code. Under A: the disclosure line in `run start`, `run drive` and the wizard. Under B: the acknowledgement, its migration and `PR_CODE_NOT_ACKNOWLEDGED`.
   - Files: `revert-job.ts`, `headless.ts` (start, wait, process-group kill, ceiling, environment helper), `revert-check.ts:157-160`, `work.ts`, `stage-spec.ts`, `skip-reasons.ts`, `tui/source.ts` (old runs), `cleanup.ts` (`stopPids`), `skills/review-pr/headless.md`, `skills/review-audit/SKILL.md`, `docs/revert-check.md`.
   - Tests:
     - `revert-job.test.ts`: a driven run is no longer off.
     - `headless.test.ts`: the audit session waits for the check; at Deep the check comes before the session; a hung fake check with a grandchild is killed, group and all, at a test-sized ceiling.
     - `cli.test.ts` `driving a review`: a `node:test` fixture with no `package.json` writes `revert-check.json`; the check's environment has none of the GitHub, API-key or `SERVICE_*` secrets.
     - `source.test.ts`: an old driven run still shows `DRIVEN_NO_PR_CODE`.
     - A cleanup test: an `app.pids` file holding `1`, `0` or ReviewKit's own pid signals nothing at every caller.
     - A launcher test: at session end, a listed pid outside the session's group is not signalled, and `app.pids` is deleted.
     - Under B: no acknowledgement means `PR_CODE_NOT_ACKNOWLEDGED`, and the check doesn't start.
2. **The hand-off is recorded done.**
   - Files: `run-lifecycle.ts:175-179`, `headless.ts` (`driveRun`, before `releaseDrive`; print the "Waiting for you" line).
   - Tests: `cli.test.ts:856` (no `handoff` in `coverage.skipped`; the hand-off is done), with and without manual checks, and a re-drive of a run whose report is done but whose hand-off is pending.
3. **Spike: the execute sandbox** (questions above). Write the findings into this spec. No product code.
4. **Execute at Standard.**
   - Files: `headless.ts` (execute profile; prepare, install with scripts on and stop around the session), `prepare.ts`, `run-lifecycle.ts`, `stage-spec.ts:185`, `skills/review-execute/SKILL.md`, `docs/running-the-app.md`, `docs/architecture.md:47`, `:145`.
   - Tests:
     - `headless.test.ts`: Codex execute args (`--add-dir`, network on only for execute), Claude execute settings (sandbox on, no guard), and the generic-secret scrub on both hosts.
     - `cli.test.ts`: a fake execute session leaves a sleeping child, and the launcher kills it; a forged `app.pids` is ignored; Deep records `EXECUTE_NOT_AT_DEEP`.
5. **QA from the TUI and `R`, at Standard.**
   - Files: as in section 4, plus `docs/testing-a-change.md`.
   - Tests: `tui/start.test.ts:113`, `start-wizard.test.tsx:400` and `drive.test.ts:77` flip; one `cli.test.ts` QA drive reaches a QA report; one uncommitted-work QA drive.
6. **Docs:** the README level table, `docs/running-the-app.md`'s Safety section (the threat list above), and ticking V1.md's blocker.

## Spike results (step 3) and what was decided

Run on Ubuntu 24.04, as an unprivileged user, with Bubblewrap 0.9.0, Anthropic's `sandbox-runtime` 0.0.83 (the library Claude Code's sandbox is built on) and Codex CLI 0.176.0's `codex sandbox -P :workspace`. No agent could log in, so nothing was tested through a live Claude Code or Codex session. An independent reviewer re-ran the tests and tried to break them.

**What Bubblewrap does well.** With a fresh pid namespace and `--die-with-parent`, killing the outer process kills everything, including `setsid` daemons that survive a process-group kill. ReviewKit's whole test suite passes inside it with no network (1816 of 1817; the one failure asserts a process group above 1), and a malicious `postinstall` could not read `~/.ssh`, gh's token or the agent logins, nor write the checkout's hooks or shell profiles.

**What it does not.** macOS has no Bubblewrap or pid namespaces. Ubuntu 24.04 needs an AppArmor profile or a sysctl for it to start. The network is all or nothing (installs need it). There are no memory, disk or process limits. The worktree's `.git` pointer file can be rewritten by PR code so that a later host-side git call runs its config's programs (fixed in the revert check: it names the git directory it read before PR code ran).

**Questions 1 to 8 of §2.** Claude's sandbox library and Codex's both give every command a fresh pid namespace, and Claude's a fresh network namespace too: a background app does not survive to the next command on either host, so the agent can't start the app in one command and probe it in the next while a host sandbox is on. Codex's `:workspace` reads the whole filesystem, and with the network restricted even loopback sockets fail.

**Decided (the owner, 2026-12-11).**
- **No sandbox in v1:** consent once per repository is the protection. Bubblewrap is parked.
- **The agent starts the app, with no host sandbox.** The notes are prose (database, logins, flags), so ReviewKit can't start the app itself. The launcher prepares the worktree and installs with install scripts on, then execute's session has no Bash guard and no host sandbox (Claude: any command allowed, its own sandbox off; Codex: `danger-full-access`). Its environment keeps its own login and proxy, and drops other secrets and `DATABASE_URL`.
- **The agent probes with `curl` on localhost.**
- **Cleanup:** when the session ends the launcher signals its process group, then kills every process whose working directory is the app worktree (`app-sweep.ts`). `app.pids` is never trusted. A database or container started elsewhere is not found.
- **Execute at Deep stays out of v1.**

## Parked

- Deep's execute: splitting the single session into plan, explain and audit; then execute; then nearby and report.
- An agent hand-off that starts the app for the person's manual checks.
- Refusing PR code from forks (run start doesn't fetch `isCrossRepository` today).

## Risks and open questions

- **If spike question 1 or 2 is a no,** execute is skipped on that host. Is v1 acceptable with execute on one host only?
- **The app install with scripts on (§2)** runs new PR code for QA and uncommitted work. Accept it, or keep scripts off there?
- **Codex execute has full network.** Accept it, or keep execute off on Codex?
- **Apps that need Docker or a system database** may not start inside a sandbox. Execute then comes back inconclusive.
- **The consent choice (A or B)** and the 15-minute ceiling are the owner's to pick.
