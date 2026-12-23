/**
 * Where the report browser gets its data and makes its changes: the state
 * database, through the same functions the CLI commands use. Reading is what
 * `status` and `finding status` read; filing and dismissing is
 * `finding file|dismiss` (decideFindings). Never report.md.
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { assess, budgetRowOf, OPTIONAL_WORK, tokensOf } from '../review/budget'
import { reviewProblems } from '../review/check-review'
import { decideFindings } from '../review/findings'
import { runStatus, targetFindings, type TargetFinding } from '../review/lifecycle'
import { repoAnalytics, repoOverview, type RepoAnalytics, type RepoOverview } from '../review/overview'
import { levelTraits, profileOf, type RunProfile } from '../review/profiles'
import { liveJob, pidAlive, prCodeQuestion, revertOff, runsPrCode } from '../review/revert-job'
import { repoRoot } from '../review/run-context'
import { workspaceOwner } from '../review/repo'
import { nextStages, parseRunId, PREREQUISITES, type RunState, type Stage } from '../review/runs'
import { DEFAULT_SETTINGS, loadSettings, planReviews } from '../review/settings'
import { closeoutLeft, finishRefusal, openTasks, tasksText } from '../review/finish-refusal'
import { environmentOf, handoffStateOf, readHandoff } from '../review/handoff-state'
import { openRepoDb, type Db } from '../review/db'
import { acknowledgePrCode, prCodeAcknowledged } from '../review/pr-code-consent'
import { activeRuns, getRun, launched, launchedRuns, leaseExpired, reportDoneAt, reviewRecordOf, runDetails, runsOf, stagesOf, type Run, type WaitingFor } from '../review/run-records'
import { finishedRuns } from '../review/history'
import { isTargetKey } from '../review/target'
import { inputOf } from '../review/logs'
import { sumKnown, timingsOf } from '../review/timings'
import type { UsageSummary } from '../review/attribution'
import { findingCounts, safeText, sanitize, type Mark, type Review, type ReviewFinding } from './model'
import { runGroup, withoutSession } from '../review/process-group'
import { selfArgs } from '../review/self'
import { actionsOf, actionText, originText } from '../review/actions'
import { recordCheckResult, withRecorded, type CheckResultStatus } from '../review/manual'
import { DRIVEN_NO_PR_CODE } from '../review/skip-reasons'
import { agentPrompt } from '../review/agent-guide'
import { logLines, logTail } from '../review/log-tail'
import type { Host } from '../review/settings'
import type { RevertProgress, RunProgress, StageProgress, StageUsage, Usage } from './progress'

/** One run, as the run picker lists it: a finished review (the rows of `reviewkit status`), or one still going. */
export interface RunSummary {
  id: string
  /** `finished`, or for a run still going `active`, `preparing`, or `interrupted` once a headless lease ran out. */
  state: RunState
  /** "PR #7", or the target key for a target other than a PR. */
  subject: string
  pr: number
  target: string
  level: string
  /** What the run's profile shows after the level (`QA`), if anything. */
  label?: string
  /** Whether the run records code findings, so its findings count means something. */
  codeFindings: boolean
  createdAt: string
  finishedAt: string | null
  findings: number
  /** The commit reviewed, as `status` lists it. */
  head: string
  /** A run still going that waits for a person: for its estimate's confirmation, for you at closeout (#153), or for a decision on its spent budget (#161). */
  waitingFor?: WaitingFor
  /** What it waits for, in words ("the headless draft is ready to finish"), when the CLI recorded it. */
  waitingReason?: string
  /**
   * When the review was delivered (its hand-off's end, else its report's), set
   * only while closeout is all that's left of a run still going (closeoutLeft, #153).
   */
  deliveredAt?: string
  /** How a stopped run stopped (cancelled, replaced, stale…). */
  disposition?: string
  /**
   * What `R` does to it (#161): run it, for one set up that nothing runs yet;
   * run it again, for an interrupted one; confirm its estimate and run it, for
   * one that waits for that; answer its budget checkpoint and run it on, for
   * one stopped there. Unset when `reviewkit run drive` has nothing to do.
   */
  drive?: DriveKind
  /** For a run stopped at its budget checkpoint (`drive: 'budget'`): its budget, what it used, and the optional work left. */
  budget?: BudgetWait
  /** What the app a hand-off (H) prepared is doing: still being prepared, or up. Unset: none. */
  handoff?: 'preparing' | 'ready'
  /** Why `R` can't run it, as `run drive` would refuse it, for a run still going that it can't run. */
  driveBlocked?: string
  /** The host its run start pinned, which `run drive` runs it on, for a run `R` can run. */
  host?: Host
  /** The newest thing a person did to it after its report, and where it came from (#158): what history shows. Set by `targets()`. */
  lastAction?: RunActivity
}

export interface OpenedRun {
  run: RunSummary
  /** Absent when the run kept only its Markdown report (it predates review.json). */
  review?: Review
  marks: Map<string, Mark>
  /** What the finished run still asks of you, in words ("1 manual check (M2) · post requested"), when anything (#158). It doesn't keep the run open. */
  tasks?: string
  /** What a hand-off (H) wrote in the checklist: its Prepared environment section. */
  environment?: string
}

/** A decision on a finding, or undoing one (`finding reopen`). */
export type Decision = 'file' | 'dismiss' | 'reopen'

/** One thing a person did to a run after its report (actions.ts), in words, for the Runs tab. */
export interface RunActivity {
  /** "dismissed F2 (decided)", "reopened F2", "M1: pass (works on iOS)". */
  text: string
  /** Where it came from: "the TUI", "the CLI", "Claude Code", "Codex", "an agent". */
  via: string
  at: string
}

/**
 * One target (a PR, commits, a commit, an uncommitted snapshot) as history
 * lists it: its runs, newest first, and its findings now, across them.
 */
export interface TargetSummary {
  /** The target's run number key: the PR, or minus the target's id. */
  pr: number
  /** The target key (`pr-7`, `range-…`). */
  target: string
  /** "PR #7", or the target key. */
  subject: string
  /** Every run of it, every state and purpose, newest first. */
  runs: RunSummary[]
  /** Its findings now, merged across its code reviews, by findingFate: open, dismissed, and resolved by a newer run. Undefined without a finished code review. */
  findings?: { open: number; dismissed: number; resolved: number }
  /** When it was last active: the newest start or finish of its runs. */
  lastActive: string
}

/** A finding of a target, merged across its runs, with what the run that last raised it says about it, when its review.json can be read. */
export interface MergedFinding extends TargetFinding {
  detail?: ReviewFinding
}

/** One target's review: what the review screen shows. */
export interface OpenedTarget {
  pr: number
  target: string
  subject: string
  /** Every run of it, oldest first: the Runs tab's timeline, with what was done to each after its report, oldest first. */
  runs: (RunSummary & { incremental: boolean; activity?: RunActivity[] })[]
  /** Each finding once (targetFindings), resolved ones kept and marked. */
  findings: MergedFinding[]
  /** Whether any of its runs is a code review, so it has a Findings tab. */
  codeReview: boolean
  /** The newest finished run with its review: the verdict, the reading guide and the hand-off. */
  latest?: OpenedRun
}

/** A run command the review screen runs as a person would type it (`audience: 'user'`). */
export type RunCommand = 'cancel' | 'finish'

/**
 * Why a run can be driven (RunSummary.drive): nothing runs it yet, it was
 * interrupted (or stopped between stages), it waits for its estimate's
 * confirmation, or it stopped at its budget checkpoint for your decision.
 */
export type DriveKind = 'start' | 'resume' | 'confirm' | 'budget'

/** A run stopped at its budget checkpoint: the soft budget, what it used (as the checkpoint recorded it), and the optional stages left. */
export interface BudgetWait { tokens: number; used: number | null; left: Stage[] }

/**
 * The budget checkpoint's answer, recorded with `reviewkit budget` before the
 * run goes on: raise the budget to `continue` input tokens, or stop optional work.
 */
export type BudgetAnswer = { continue: number } | 'finish'

/**
 * What `reviewkit run drive` takes from the TUI: the host (else the run's own,
 * as run drive picks it), whether its estimate is confirmed, and the answer to
 * its budget checkpoint, which `reviewkit budget` records first.
 */
export interface DriveOptions { host?: Host; confirm?: boolean; budget?: BudgetAnswer }

/** What `reviewkit run handoff` takes from the TUI: the host (else the run's own), or `stop`, which stops the app it prepared. */
export type HandoffOptions = Pick<DriveOptions, 'host'> & { stop?: boolean }

/**
 * Where a hand-off preparation (H) stands, for the TUI's hand-off panel, read
 * again each time the panel draws: preparing (its launcher lives), ready (the
 * app is up), failed (with why, also when its launcher died mid-way), or none
 * (never prepared, or stopped).
 */
export interface HandoffStatus {
  state: 'preparing' | 'ready' | 'failed' | 'none'
  startedAt?: string
  endedAt?: string
  /** Why it failed; for a ready app, what the session said went wrong, if anything. */
  reason?: string
  /** The checklist's Prepared environment section: URLs, test logins, how to reach each check. */
  environment?: string
  /**
   * The last lines the preparation printed (handoff.log), then its agent
   * session's (agent.log), cleaned; only a log written since it started (the
   * review's own sessions write agent.log too), and only when asked for.
   */
  log: string[]
}

/**
 * The reviews ReviewKit runs now on one host, in every repository, and how
 * many may run at once on a plan before the TUI asks first (#161,
 * `planReviews`). Each by its run id and its checkout's folder name.
 */
export interface PlanLoad { limit: number; running: { id: string; where: string }[] }

/** Text the review screen sends to GitHub (#158): the whole report or chosen findings as a PR comment (`post`), or an issue draft (`issue`). */
export type SendRequest =
  | {
    kind: 'post'; run: string; findingIds: string[]
    /** `approve` or `request-changes` submit a review on the PR; the default is a plain comment. */
    event?: 'comment' | 'approve' | 'request-changes'
    /** The text you wrote, sent in place of the generated one (`--body-file`). */
    text?: string
  }
  | { kind: 'issue'; run: string; draft: string }

/** What `post|issue … --json` prints before sending: the exact text, the token that sends exactly it, and where it goes. */
export interface SendPreview {
  kind: 'post' | 'issue'
  run: string
  repository: string
  /** A post's PR. */
  pr?: number
  /** An issue's title and the label it gets (null: none). */
  title?: string
  label?: string | null
  body: string
  /** The findings sending it records as filed. */
  files: string[]
  /** A post's verdict. */
  event?: 'comment' | 'approve' | 'request-changes'
  token: string
}

export interface ReviewSource {
  /** The checkout that `path:line` locations resolve in. */
  root: string
  recent(): RunSummary[]
  /** The runs still going, newest first. */
  active(): RunSummary[]
  open(id: string): OpenedRun
  /**
   * Where a run is: its stages, budget and revert check, read from the
   * database and its workspace. Cheap enough to poll. `measured` is the
   * latest `measure` (null when it found nothing; undefined before the first),
   * which the budget is checked against.
   */
  progress(id: string, measured?: number | null): RunProgress
  /**
   * The input tokens the run used, from the host logs as `status <run> --verbose --json`
   * reports them. Reading the logs is slow and memory-hungry, so it runs in a
   * child process and resolves later; `signal` stops it.
   */
  measure(id: string, signal?: AbortSignal): Promise<Usage>
  /** Record a decision as `finding file|dismiss|reopen` does, as the TUI; returns the lines that command prints. Throws when refused. */
  decide(id: string, findingIds: string[], decision: Decision, reason?: string, kind?: string): Promise<string[]>
  /**
   * Record a manual check's result as `reviewkit manual <run> <check> --result …` does, as the TUI;
   * returns the line that command prints. Throws when refused.
   */
  recordCheck(id: string, checkId: string, status: CheckResultStatus, note?: string): Promise<string[]>
  /** Every target of this repository with a run, in any state, by when it was last active. */
  targets(): TargetSummary[]
  /** One target's review, by its run number key (`pr`). Throws when it has no run here. */
  openTarget(pr: number): OpenedTarget
  /** Why `reviewkit run finish <id>` would refuse now, or undefined when it would finish it. Read-only. */
  finishRefusal(id: string): string | undefined
  /** `reviewkit run cancel|finish <id>` in a child process; resolves to what it printed, rejects with its refusal. */
  act(id: string, command: RunCommand): Promise<string[]>
  /**
   * Delete a target's reviews for good, as `reviewkit cleanup <pr> --history` does, in a child process:
   * its runs, findings and workspace. Rejects with why not when a run of it is still going. Absent where nothing can delete (a fixture may stub it).
   */
  remove?(pr: number): Promise<void>
  /**
   * `reviewkit run drive <id>` (#161), detached: it goes on when the TUI
   * quits, and its output goes to the run's workspace. Resolves once it is
   * under way (or done); rejects with its refusal when it stops at once.
   * With `budget`, records the checkpoint's answer (`reviewkit budget`) first,
   * and rejects with its refusal without driving. Absent where nothing can
   * run a review (a fixture may stub it).
   */
  drive?(id: string, options?: DriveOptions): Promise<DriveStarted>
  /**
   * `reviewkit run handoff <id>`, detached like `drive`: it makes the app ready for a
   * person to test a delivered review by hand, and leaves it running until they stop
   * it (`stop`, a quick child command). Its output goes to the run's workspace (HANDOFF_LOG). Absent where nothing can.
   */
  handoff?(id: string, options?: HandoffOptions): Promise<DriveStarted>
  /**
   * Where run `id`'s hand-off preparation stands (HandoffStatus), for the hand-off panel and H;
   * its logs only with `logs`, which the open panel asks for. Absent where nothing can prepare an app.
   */
  handoffStatus?(id: string, options?: { logs?: boolean }): HandoffStatus
  /** What runs on `host` now, and the plan path's limit (#161): the New review popup and R ask first at the limit. Absent: they don't. */
  planLoad?(host: Host): PlanLoad
  /**
   * The question the New review popup and R ask before a review ReviewKit runs may
   * run this repository's PR code (#185), or undefined: once a person allowed
   * it, or with `id`, for a run that would run none (its revert check is off); `always`
   * asks even then, for what runs PR code whatever the run's own switches say (a hand-off).
   * Absent: they don't ask, and the run records why it ran none.
   */
  prCodeQuestion?(id?: string, always?: boolean): string | undefined
  /** Record that a person allowed it, after a y to prCodeQuestion's question. A no records nothing. */
  allowPrCode?(): void
  /**
   * `reviewkit post|issue … --json` in a child process (#158): the exact text it
   * would send, and its token. Read-only, but an issue's preview asks GitHub
   * for its label. Absent where nothing can be sent (a fixture may stub it).
   */
  preview?(request: SendRequest): Promise<SendPreview>
  /** `reviewkit post|issue … --confirm <token>` in a child process: sends exactly what that preview showed, or rejects with its refusal. */
  send?(request: SendRequest, token: string): Promise<string[]>
  /**
   * This repository's tokens, run outcomes and finding fates over all its
   * reviews (overview.ts), for the Usage screen. Absent where the source has
   * none (a fixture): the screen then says it can't be read.
   */
  overview?(): RepoOverview
  /**
   * A mark that changes whenever another process (a shell, an agent, a run)
   * commits to the database: the screen polls it and reads again when it
   * moves. Absent where nothing else writes (a fixture).
   */
  changeMark?(): string
  /**
   * The prompt that hands a run to your own agent (#158), as `reviewkit guide
   * run <id> [--with-report]` prints it. Throws for a run without a report.
   * Absent where there's no installation to point at (a fixture).
   */
  agentPrompt?(id: string, withReport?: boolean): string
  /** Where a run is checked out: where `A` starts your agent, which may be another worktree than this one. */
  checkoutOf?(id: string): string
  /**
   * The stats export's stage yield, rule and model outcomes, stage states and
   * Lite block for this repository (overview.ts), for Usage's other tabs. Slower
   * than `overview`: the screen reads it only when one of those tabs first shows.
   */
  analytics?(): RepoAnalytics
  close(): void
}

/** What a run's profile says a run list shows: its label, and whether it has code findings to count. */
function labelOf(run: Run): Pick<RunSummary, 'label' | 'codeFindings'> {
  const { label, codeFindings } = profileOf(run)
  return { ...(label ? { label } : {}), codeFindings }
}

/** A stack review's name: its PRs, bottom to top (`Stack #12 → #13 → #14`), or just its ends past three. Undefined for any other run. */
export function stackSubject(run: Pick<Run, 'target' | 'config'>): string | undefined {
  const prs = run.target.startsWith('stack-') ? run.config?.stack?.map(({ number }) => `#${number}`) : undefined
  if (!prs?.length) return undefined
  return `Stack ${prs.length > 3 ? `${prs[0]} … ${prs.at(-1)} (${prs.length} PRs)` : prs.join(' → ')}`
}

function summaryOf(run: Run & { findingCount?: number }, db?: Db): RunSummary {
  const state = run.state === 'active' && leaseExpired(run) ? 'interrupted' : run.state
  const deliveredAt = db && state === 'active' && closeoutLeft(db, run) ? deliveryOf(db, run) : undefined
  const drive = db ? driveOf(db, run, state, Boolean(deliveredAt)) : undefined
  const handoff = state === 'finished' || deliveredAt ? handoffStateOf(run) : undefined
  return {
    id: run.id, head: run.head, state, pr: run.pr, target: run.target,
    subject: run.pr > 0 ? `PR #${run.pr}` : stackSubject(run) ?? run.target, level: run.level,
    ...labelOf(run), createdAt: run.createdAt, finishedAt: run.finishedAt, findings: run.findingCount ?? 0,
    ...(state === 'active' && run.waitingFor ? { waitingFor: run.waitingFor } : {}),
    ...(state === 'active' && run.waitingFor && run.waitingReason ? { waitingReason: run.waitingReason } : {}),
    ...(deliveredAt ? { deliveredAt } : {}),
    ...(handoff ? { handoff } : {}),
    ...(state === 'abandoned' && run.disposition ? { disposition: run.disposition } : {}),
    ...(drive ? ('kind' in drive ? { drive: drive.kind } : { driveBlocked: drive.why }) : {}),
    ...(drive && 'kind' in drive && run.config?.host ? { host: run.config.host } : {}),
    ...(db && drive && 'kind' in drive && drive.kind === 'budget' ? { budget: budgetWaitOf(db, run) } : {}),
  }
}

/** A run's budget at its checkpoint, as the checkpoint recorded it. */
function budgetWaitOf(db: Db, run: Run): BudgetWait {
  const left = stagesOf(db, run.key).filter(({ stage, state }) => OPTIONAL_WORK.includes(stage) && (state === 'pending' || state === 'failed')).map(({ stage }) => stage)
  return { tokens: tokensOf(db, run) ?? 0, used: budgetRowOf(db, run.key)?.used ?? null, left }
}

/**
 * What `R` would do to a run, as `run drive`'s claim (claimDrive) takes it,
 * or why it can't, in claimDrive's words; undefined for a run that has
 * stopped. An interactive run only, and not one that needs execute at Deep
 * (it runs at Standard in v1). Interrupted: run it again. Still going with
 * no launcher: answer its budget checkpoint when its launcher stopped there,
 * confirm its estimate when it waits for that, run it when nothing has begun
 * a stage, and run it on when a launcher ran it before (its checkpoint
 * answered in a terminal). A run partway through in a person's own agent
 * session is theirs, and one delivered waits for closeout.
 */
function driveOf(db: Db, run: Run, state: RunState, delivered: boolean): { kind: DriveKind } | { why: string } | undefined {
  if (state === 'finished' || state === 'abandoned') return undefined
  if (run.mode !== 'interactive') {
    return { why: `run ${run.id} is a headless draft from an older ReviewKit: cancel it with \`reviewkit run cancel ${run.id}\`` }
  }
  const profile = profileOf(run)
  if (!profile.followsStageSettings && profile.stages.includes('execute') && !levelTraits(run.level).perStageSessions) {
    return { why: `run ${run.id} is a ${profile.label ?? 'review'} run at Deep: it needs execute, which runs at Standard in v1` }
  }
  if (state === 'interrupted') return { kind: 'resume' }
  if (state === 'preparing') return { why: `run ${run.id} is preparing its workspace` }
  if (run.headlessLeaseUntil !== undefined) return { why: `a launcher already runs run ${run.id}` }
  if (delivered) return { why: `run ${run.id} has its report: only closeout is left (F)` }
  if (run.waitingFor === 'budget') return { kind: 'budget' }
  if (run.waitingFor === 'confirmation') return { kind: 'confirm' }
  const stages = stagesOf(db, run.key)
  if (unclaimed(run, state, stages)) return { kind: 'start' }
  if (launched(run)) return { kind: 'resume' }
  const begun = stages.filter((row) => row.startedAt).map((row) => row.stage)
  return { why: `run ${run.id} is being reviewed in an agent session (${begun.join(', ')} begun): continue it there, or take it over in a terminal with \`reviewkit run drive ${run.id} --take-over\`` }
}

/** When a run was delivered: its hand-off's end when it ran, else its report's. */
function deliveryOf(db: Db, run: Run): string | undefined {
  const handoff = stagesOf(db, run.key).find(({ stage }) => stage === 'handoff')
  const handedOff = handoff?.state === 'done' ? handoff.endedAt : null
  return handedOff ?? reportDoneAt(db, run.key)
}

/** The newest moment a run was active: its finish, else its start. */
const activeAt = (run: RunSummary): string => run.finishedAt && run.finishedAt > run.createdAt ? run.finishedAt : run.createdAt

/** Why `reviewkit run cancel` would refuse a run, as cancelRun does, or undefined. */
export function cancelRefusal(run: Pick<RunSummary, 'id' | 'state'>): string | undefined {
  return ['active', 'preparing', 'interrupted'].includes(run.state) ? undefined : `run ${run.id} is ${run.state}: only an active, preparing or interrupted run can be cancelled`
}

/** Why a target can't be deleted while this run of it exists, or undefined: only a run that has ended can go. */
export function removalBlock(run: Pick<RunSummary, 'id' | 'state'>): string | undefined {
  return run.state === 'finished' || run.state === 'abandoned' ? undefined : `run ${run.id} is still going: open it and stop it (x) first`
}

/** What the run's profile says about a stage, so the screen doesn't decide from the purpose or level itself. */
function profileNote(profile: RunProfile, stage: Stage): string | undefined {
  if (profile.singlePass === stage) return 'the whole review, in one pass'
  if (profile.executeOnDemand && stage === 'execute') return 'only for an untested high-risk case'
  return undefined
}

/**
 * The revert check: off and why, running, its saved result, or not started yet. Reads the workspace; never throws.
 * A driven run's launcher records why it ran none in the result (`skipped`, #185), before its audit. A driven run
 * from before the launcher ran the check, active or not, has its audit done with no result, and
 * `DRIVEN_NO_PR_CODE` on its execute or hand-off: it shows that (spec §6).
 */
function revertOf(run: Run, stages: { stage: Stage; state: string; reason?: string | null }[], settingOn: boolean): RevertProgress {
  const off = revertOff(run, settingOn)
  if (off) return { state: 'off', text: off }
  const ws = join(run.root, run.workspace)
  try {
    if (liveJob(ws)) return { state: 'running', text: "the PR's tests, with its source reverted" }
    const file = join(ws, 'revert-check.json')
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { applicable?: boolean; skipped?: boolean; reason?: string; summary?: Record<string, number> }
      if (saved.skipped === true) return { state: 'off', text: saved.reason ?? 'not run' }
      if (saved.applicable === false) return { state: 'done', text: `not applicable: ${saved.reason ?? 'no reason given'}` }
      const counts = Object.entries(saved.summary ?? {}).filter(([, n]) => typeof n === 'number' && n > 0).map(([verdict, n]) => `${n} ${verdict}`)
      return { state: 'done', text: counts.length ? counts.join(' · ') : 'no changed test case ran' }
    }
  } catch {
    // A result being written, or a workspace already trimmed: say nothing more than the stages do.
  }
  const audit = stages.find((s) => s.stage === 'audit')?.state
  // Finished or still waiting for the person (delivered, at its budget): a driven run's audit that is done
  // without any result, launcher's or skip, is from before the launcher ran the check.
  if (audit === 'done' && stages.some((s) => (s.stage === 'execute' || s.stage === 'handoff') && s.reason === DRIVEN_NO_PR_CODE)) {
    return { state: 'off', text: DRIVEN_NO_PR_CODE }
  }
  if (run.state !== 'active' && run.state !== 'preparing') return { state: 'not run', text: 'no result in the workspace' }
  if (audit === 'pending' || audit === 'failed') return { state: 'waiting', text: 'starts before the audit' }
  return { state: 'not run', text: audit === 'skipped' ? 'no audit in this run' : `the audit is ${audit ?? 'absent'}` }
}

/** Whether the settings turn execute on, for a question asked before there is a run. */
function executeSettingOn(): boolean {
  try {
    return loadSettings().stages.execute
  } catch {
    return DEFAULT_SETTINGS.stages.execute
  }
}

/** The settings' revert check switch, for runs started before it was pinned in their config. */
function revertSetting(): boolean {
  try {
    return loadSettings().stages.revertCheck
  } catch {
    return DEFAULT_SETTINGS.stages.revertCheck
  }
}

/** An interactive run still going that has never begun a stage and no launcher holds (`run drive`, #161): set up, and nothing runs it. */
const unclaimed = (run: Run, state: string, stages: ReturnType<typeof stagesOf>): boolean =>
  state === 'active' && run.mode === 'interactive' && run.headlessLeaseUntil === undefined && !stages.some((s) => s.startedAt)

/** A run's progress, read from the database: what `status <run>` shows, `assess` for the budget (never `checkpoint`, which writes), and the revert check. */
export function progressOf(db: Db, run: Run, measured: number | null | undefined, settingOn: boolean): RunProgress {
  const stages = stagesOf(db, run.key)
  const details = runDetails(db, run, stages)
  const next = nextStages(details.state, stages)
  const going = details.state === 'active' || details.state === 'preparing'
  const satisfied = (stage: Stage) => ['done', 'skipped'].includes(stages.find((s) => s.stage === stage)?.state ?? 'pending')
  const profile = profileOf(run)
  // Where the time went (timings.ts, #152): each stage's attempts and script work, setup's and the scripts' time.
  const timings = timingsOf(db, run.key)
  const attemptsOf = (stage: string) => {
    const attempts = timings?.attempts.filter((a) => a.stage === stage) ?? []
    // The attempt still running counts too: the screen adds its time so far.
    const open = attempts.find((a) => a.endedAt === null)
    return attempts.length > 1 ? { attempts: { count: attempts.length, ms: sumKnown(attempts.map((a) => a.elapsedMs)), ...(open ? { runningSince: open.startedAt } : {}) } } : {}
  }
  const scriptOf = (stage: string) => {
    const ms = sumKnown(timings?.scripts.filter((s) => s.stage === stage).map((s) => s.elapsedMs) ?? [])
    return ms === null ? {} : { scriptMs: ms }
  }
  const views: StageProgress[] = stages.map((row) => ({
    stage: row.stage, state: row.state,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.inlineReason ? { inlineReason: row.inlineReason } : {}),
    waitingOn: row.state === 'pending' && going ? PREREQUISITES[row.stage].filter((s) => !satisfied(s)) : [],
    ready: (row.state === 'pending' || row.state === 'failed') && next.ready.includes(row.stage),
    ...(profileNote(profile, row.stage) ? { note: profileNote(profile, row.stage) } : {}),
    ...attemptsOf(row.stage),
    ...scriptOf(row.stage),
  }))
  const row = budgetRowOf(db, run.key)
  const tokens = tokensOf(db, run)
  // checkpoint()'s rule: while the run is active with a budget, only a fresh measurement can spend it;
  // otherwise the recorded count stands. A recorded count is never shown as measured.
  const fresh = measured ?? null
  const used = tokens !== null && run.state === 'active' ? fresh : fresh ?? row?.used ?? null
  const { status } = assess({
    tokens, used, decision: row?.decision ?? null, mode: run.mode,
    policy: run.config?.budget?.headless ?? 'skip-optional', stages,
  })
  return {
    run: summaryOf(run, db),
    state: details.state, mode: run.mode,
    ...(details.activity ? { activity: details.activity as RunProgress['activity'] } : {}),
    ...(details.waitingFor ? { waitingFor: details.waitingFor } : {}),
    ...(details.waitingReason ? { waitingReason: details.waitingReason } : {}),
    ...(unclaimed(run, details.state, stages) ? { unclaimed: true } : {}),
    ...(details.disposition ? { disposition: details.disposition } : {}),
    ...(details.dispositionDetail ? { dispositionDetail: details.dispositionDetail } : {}),
    ...(details.dispositionAt ? { dispositionAt: details.dispositionAt } : {}),
    createdAt: run.createdAt, finishedAt: run.finishedAt,
    stages: views,
    budget: {
      tokens: status.tokens, used: status.used, measured: fresh !== null, recorded: row?.used ?? null, state: status.state, decision: status.decision,
      checkpoint: status.decisionRequired, optionalPending: status.optionalPending,
    },
    revert: revertOf(run, stages, settingOn),
    ...(timings?.setupMs != null ? { setupMs: timings.setupMs } : {}),
    ...(timings?.scriptMs != null ? { scriptMs: timings.scriptMs } : {}),
  }
}

/** The structured review a finished run keeps: the database's copy, which survives cleanup, else the workspace's review.json once it passes the review schema. */
export function reviewOfRun(db: Db, run: Run): Review | undefined {
  const stored = reviewRecordOf(db, run.key)?.review
  if (stored?.findings) return stored
  const file = join(run.root, run.workspace, 'review.json')
  if (!existsSync(file)) return undefined
  // The workspace copy is a file anyone can edit: check it as `check review` does before drawing it.
  let review: unknown
  try {
    review = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`reviewkit ui: run ${run.id}'s review.json isn't JSON (${(error as Error).message}); \`reviewkit report ${run.id} --show\` prints its report`)
  }
  const problems = reviewProblems(review)
  if (problems.length) throw new Error(`reviewkit ui: run ${run.id}'s review.json isn't a valid review: ${problems[0]}`)
  return review as Review
}

/** How long `run cancel` or `run finish` may take before it is stopped. */
export const ACT_TIMEOUT_MS = 2 * 60_000

/**
 * `reviewkit run cancel|finish <id>` in a child process, as a person would type
 * it: the CLI's own refusals apply, and the TUI never waits on it. It runs
 * without a session's variables, as the person's own command, and is left to
 * finish if the TUI exits first.
 */
export function actInChild(root: string, id: string, command: RunCommand, options: { bundle?: string; timeoutMs?: number } = {}): Promise<string[]> {
  return cliInChild(root, ['run', command, id], options).then(said)
}

const said = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)

/**
 * A user command (`args`, after `reviewkit`) in a child process, as a person
 * would type it, with the TUI as its origin: resolves to what it printed,
 * rejects with the first line of its refusal. Left to finish if the TUI exits.
 */
export function cliInChild(root: string, args: string[], { bundle, timeoutMs = ACT_TIMEOUT_MS }: { bundle?: string; timeoutMs?: number } = {}): Promise<string> {
  const name = args.slice(0, args[0] === 'run' ? 2 : 1).join(' ')
  return runGroup(process.execPath, selfArgs(args, bundle),
    { cwd: root, env: { ...withoutSession(process.env), REVIEWKIT_ORIGIN: 'tui' }, timeoutMs, killOnExit: false, label: name }).then(({ code, stdout, stderr, error, stopped }) => {
    if (stopped) throw new Error(`reviewkit ${name} ${stopped}`)
    if (code !== 0) {
      const why = said(stderr)[0] ?? error?.message.split('\n')[0] ?? `reviewkit ${name} exited with ${code ?? 'a signal'}`
      throw new Error(why.replace(/^reviewkit (?:run )?\w+ refused: /, '').replace(/^reviewkit: /, ''))
    }
    return stdout
  })
}

/** The log `run drive`'s own output goes to when the TUI starts it, in the run's workspace beside the agent's (headless.ts's AGENT_LOG). */
export const DRIVE_LOG = 'drive.log'

/** The log `run handoff`'s own output goes to when the TUI starts it, in the run's workspace. */
export const HANDOFF_LOG = 'handoff.log'

/** The agent's log in the run's workspace (headless.ts's AGENT_LOG, not imported: the TUI bundle leaves the launcher out). */
const AGENT_LOG_FILE = 'agent.log'

/** How many lines of each log the hand-off panel shows. */
const HANDOFF_LOG_LINES = 4

/** How much older than the preparation a log may look and still be its own. */
const LOG_SLACK_MS = 2000

/** A log's last lines, when it was written at or after `since` (ms); none for an older log, which is another command's. */
function linesSince(log: string, since: number | undefined): string[] {
  if (since !== undefined) {
    try {
      // With a little slack: a file's time comes from the kernel's coarse clock, a few ms behind Date.now().
      if (statSync(log).mtimeMs < since - LOG_SLACK_MS) return []
    } catch { return [] }
  }
  return logLines(log, HANDOFF_LOG_LINES)
}

/**
 * Where run's hand-off preparation stands, from its record and its checklist,
 * and with `logs`, the last lines of its logs (HandoffStatus). Reading the
 * logs is the costly part: h go without. Never throws.
 */
export function handoffStatusOf(run: Pick<Run, 'root' | 'workspace'>, { logs = true }: { logs?: boolean } = {}): HandoffStatus {
  const ws = join(run.root, run.workspace)
  const record = readHandoff(run)
  const started = record ? Date.parse(record.startedAt) : NaN
  const since = Number.isNaN(started) ? undefined : started
  const log = !logs ? [] : [...linesSince(join(ws, HANDOFF_LOG), since), ...(record ? linesSince(join(ws, AGENT_LOG_FILE), since) : [])]
  if (!record) return { state: 'none', log }
  const times = { startedAt: record.startedAt, ...(record.endedAt ? { endedAt: record.endedAt } : {}) }
  if (record.state === 'preparing') {
    return pidAlive(record.pid) ? { state: 'preparing', ...times, log } : { state: 'failed', ...times, reason: 'its launcher stopped before the app was ready', log }
  }
  if (record.state === 'failed') return { state: 'failed', ...times, ...(record.reason ? { reason: record.reason } : {}), log }
  const environment = environmentOf(run)
  return { state: 'ready', ...times, ...(record.reason ? { reason: record.reason } : {}), ...(environment ? { environment } : {}), log }
}

/** How long a detached `run drive` is watched for a refusal before the TUI leaves it to run. */
export const DRIVE_SETTLE_MS = 3000

/** How a detached `run drive` was left: still running the review, or already done with it. */
export type DriveStarted = 'running' | 'done'

/** `reviewkit budget`'s arguments for the checkpoint's answer. */
export const budgetArgs = (id: string, answer: BudgetAnswer): string[] =>
  ['budget', id, ...(answer === 'finish' ? ['--finish'] : ['--continue', String(answer.continue)])]

/** `run drive`'s arguments for `id` with these options. */
export const driveArgs = (id: string, { host, confirm, handoff }: DriveOptions & { handoff?: boolean } = {}): string[] =>
  ['run', handoff ? 'handoff' : 'drive', id, ...(host ? ['--host', host] : []), ...(confirm ? ['--confirm'] : [])]

/**
 * `reviewkit run drive <id>` detached from the TUI (#161): its own process
 * group and session leader on POSIX, its own console on Windows, stdin
 * closed, stdout and stderr appended to `log`. Not tracked, so it survives
 * quitting the TUI, as a review started in a terminal does. It is watched for
 * `settleMs`: an exit by then resolves 'done' or rejects with what it printed
 * last (a refusal), and otherwise it is left to run, and the run's progress
 * says the rest. It runs without a session's variables, with the TUI as origin.
 */
export function driveDetached(root: string, id: string, log: string, options: DriveOptions & { bundle?: string; settleMs?: number; handoff?: boolean } = {}): Promise<DriveStarted> {
  const { bundle, settleMs = DRIVE_SETTLE_MS } = options
  const command = options.handoff ? 'reviewkit run handoff' : 'reviewkit run drive'
  return new Promise((resolve, reject) => {
    let args: string[]
    let out: number
    let from: number
    try {
      // Before the log opens: finding the CLI bundle can fail, and would leave it open.
      args = selfArgs(driveArgs(id, options), bundle)
    } catch (error) {
      return reject(error)
    }
    try {
      out = openSync(log, 'a')
      from = statSync(log).size
    } catch (error) {
      return reject(new Error(`can't write ${log}: ${(error as Error).message}`))
    }
    let settled = false
    const settle = (done: () => void) => { if (!settled) { settled = true; done() } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(process.execPath, args, {
        cwd: root, env: { ...withoutSession(process.env), REVIEWKIT_ORIGIN: 'tui' },
        detached: true, windowsHide: true, stdio: ['ignore', out, out],
      })
    } catch (error) {
      return reject(new Error(`${command} didn't start: ${(error as Error).message}`))
    } finally {
      // The child has its own copy of the descriptor, if it started.
      closeSync(out)
    }
    child.unref()
    const timer = setTimeout(() => settle(() => resolve('running')), settleMs)
    timer.unref()
    child.once('error', (error) => settle(() => { clearTimeout(timer); reject(new Error(`${command} didn't start: ${error.message}`)) }))
    child.once('exit', (code, signal) => settle(() => {
      clearTimeout(timer)
      if (code === 0) return resolve('done')
      const said = logTail(log, from)
      const why = said?.split(' / ').find((line) => /^reviewkit run (?:drive|handoff)/.test(line)) ?? said ?? `${command} exited with ${signal ?? `status ${code}`}`
      reject(new Error(why.replace(/^reviewkit run (?:drive|handoff)(?: refused)?: /, '')))
    }))
  })
}

/** The arguments of `post|issue` for a request: what to type after `reviewkit`. */
export function sendArgs(request: SendRequest, bodyFile?: string): string[] {
  if (request.kind !== 'post') return ['issue', request.run, request.draft]
  return ['post', request.run, ...request.findingIds, ...(request.event && request.event !== 'comment' ? ['--event', request.event] : []), ...(bodyFile ? ['--body-file', bodyFile] : [])]
}

/**
 * Run `use` with the file your own text is passed in (`--body-file`): a folder
 * of its own that only you can read, gone when `use` is done. Without text
 * there is no file.
 */
export async function withBodyFile<T>(request: SendRequest, use: (bodyFile?: string) => Promise<T>): Promise<T> {
  if (request.kind !== 'post' || request.text === undefined) return use()
  const dir = mkdtempSync(join(tmpdir(), 'reviewkit-text-'))
  try {
    const file = join(dir, 'comment.md')
    writeFileSync(file, request.text, { mode: 0o600 })
    return await use(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** `post|issue … --json` in a child: the exact text it would send, and its token. */
export function previewInChild(root: string, request: SendRequest, options: { bundle?: string; timeoutMs?: number } = {}): Promise<SendPreview> {
  return withBodyFile(request, (file) => cliInChild(root, [...sendArgs(request, file), '--json'], options)).then((stdout) => {
    const json = JSON.parse(stdout) as SendPreview
    return {
      kind: json.kind, run: json.run, repository: json.repository, body: json.body, files: json.files, token: json.token,
      ...(json.pr !== undefined ? { pr: json.pr } : {}), ...(json.title !== undefined ? { title: json.title, label: json.label ?? null } : {}),
      ...(json.event !== undefined ? { event: json.event } : {}),
    }
  })
}

/** How long one token measurement may take before it is stopped. */
export const MEASURE_TIMEOUT_MS = 5 * 60_000

/**
 * `reviewkit status <run> --verbose --json` in a child process: the usage code
 * `status --verbose` runs (usage.ts, read-only without --record), with the
 * log reading's time and memory kept off the TUI's process, so keys stay
 * responsive. The child leads its own process group (process-group.ts): an
 * abort (leaving run progress), the timeout or the TUI's exit stops the git
 * or gh it waits on too.
 */
export function measureInChild(root: string, id: string, active: boolean, signal?: AbortSignal, { bundle, timeoutMs = MEASURE_TIMEOUT_MS }: { bundle?: string; timeoutMs?: number } = {}): Promise<Usage> {
  return runGroup(process.execPath, selfArgs(['status', id, '--verbose', '--json'], bundle),
    { cwd: root, signal, timeoutMs }).then(({ code, stdout, stderr, error, stopped }) => {
    if (stopped) throw new Error(`tokens not measured: reviewkit status ${stopped}`)
    // It exits 1 when nothing could be attributed, and still prints the collection's gaps.
    let out: Partial<UsageSummary> & { collection?: { gaps?: string[]; fromRecord?: boolean } }
    try {
      out = JSON.parse(stdout)
    } catch {
      const said = stderr.split('\n').find((line) => line.trim())?.trim()
      const why = error?.message.split('\n')[0] ?? `reviewkit status exited with ${code ?? 'a signal'} and printed no JSON${said ? `: ${said}` : ''}`
      throw new Error(`tokens not measured: ${why}`)
    }
    const gaps = out.collection?.gaps ?? []
    // status prefers a saved record when the live logs are missing or smaller; checkpoint() reads the live logs
    // only, so for a run still going a saved record is no measurement.
    if (active && out.collection?.fromRecord) return { used: null, gaps: ['Only a saved usage record was found; the live host logs are missing or incomplete.', ...gaps] }
    // Each stage's input tokens, its calls and the models that made them, added up over agents, models and roles.
    const stages: Record<string, StageUsage> = {}
    for (const row of out.rows ?? []) {
      const entry = stages[row.stage] ??= { tokens: 0, calls: 0, models: [] }
      entry.tokens += inputOf(row.tokens)
      entry.calls += row.calls
      if (row.model && !entry.models.includes(row.model)) entry.models.push(row.model)
    }
    return { used: out.total ? inputOf(out.total.tokens) : null, gaps, stages }
  })
}

export function openSource(root = repoRoot()): ReviewSource {
  const { db, repo } = openRepoDb(root)
  const settingOn = revertSetting()
  const known = (id: string): Run => {
    const run = getRun(db, repo, id)
    if (!run) throw new Error(`reviewkit ui: no run ${id} in this repository; \`reviewkit status\` lists the finished reviews`)
    return run
  }
  const finished = (id: string): Run => {
    const run = getRun(db, repo, id)
    if (!run) throw new Error(`reviewkit ui: no run ${id} in this repository; \`reviewkit status\` lists the finished reviews`)
    if (run.state !== 'finished') {
      throw new Error(`reviewkit ui: run ${id} is ${run.state}; the report browser opens finished reviews (\`reviewkit status ${id}\` shows where it is)`)
    }
    return run
  }
  const open = (id: string): OpenedRun => {
    const run = finished(id)
    const review = reviewOfRun(db, run)
    const marks = new Map<string, Mark>()
    for (const f of runStatus(db, run).findings) {
      if (f.decision === 'filed' || f.decision === 'dismissed') {
        marks.set(f.findingId, {
          decision: f.decision, ...(f.dismissalKind ? { kind: f.dismissalKind } : {}), ...(f.reason ? { reason: f.reason } : {}), ...(f.decidedBy ? { by: f.decidedBy } : {}),
        })
      }
    }
    // A check's result recorded after the report (`reviewkit manual`, #158) is the one to show.
    const checked = review?.manualChecks?.length ? { ...review, manualChecks: withRecorded(db, run, review.manualChecks) } : review
    const tasks = tasksText(openTasks(db, run))
    const environment = environmentOf(run)
    return { run: summaryOf(run, db), review: checked, marks, ...(tasks ? { tasks } : {}), ...(environment ? { environment } : {}) }
  }
  /**
   * A target's findings, merged (targetFindings), each with its details from
   * the review of the run that last raised it. A run whose findings were never
   * recorded one by one (only its review.json) stands in with its review's
   * findings, status unknown, as targetFindings stands in an untracked run.
   */
  const mergedOf = (pr: number, { details = true }: { details?: boolean } = {}): { view: ReturnType<typeof targetFindings>; findings: MergedFinding[] } => {
    const view = targetFindings(db, repo, pr)
    const reviews = new Map<string, Review | undefined>()
    const reviewOf = (id: string) => {
      if (!reviews.has(id)) {
        try { reviews.set(id, reviewOfRun(db, getRun(db, repo, id)!)) } catch { reviews.set(id, undefined) }
      }
      return reviews.get(id)
    }
    if (!view.findings.length) {
      const last = view.runs.filter((run) => run.state === 'finished').at(-1)
      const review = last && reviewOf(last.id)
      if (last && review?.findings.length) {
        const ref = { id: last.id, head: last.head }
        const { marks } = open(last.id)
        return {
          view,
          findings: review.findings.map((detail): MergedFinding => {
            const mark = marks.get(detail.findingId)
            return {
              findingId: detail.findingId, rule: detail.rule, models: [], track: detail.findingId, fingerprint: detail.findingId,
              status: 'unknown', open: true, firstRaised: ref, lastRaised: ref,
              ...(mark ? { decision: { status: mark.decision, run: last.id, findingId: detail.findingId, ...(mark.reason ? { reason: mark.reason } : {}), ...(mark.kind ? { dismissalKind: mark.kind as never } : {}), ...(mark.by ? { by: mark.by } : {}) } } : {}),
              decideOn: { run: last.id, findingId: detail.findingId }, detail,
            }
          }),
        }
      }
    }
    return {
      view,
      findings: !details ? view.findings : view.findings.map((f): MergedFinding => {
        const detail = reviewOf(f.lastRaised.id)?.findings.find((one) => one.findingId === f.findingId)
        return { ...f, ...(detail ? { detail } : {}) }
      }),
    }
  }
  return {
    root,
    recent: () => finishedRuns(db, repo).map((run) => summaryOf(run, db)),
    active: () => activeRuns(db, repo).map((run) => summaryOf(run, db)),
    progress: (id, used) => progressOf(db, known(id), used, settingOn),
    measure: async (id, signal) => {
      const run = known(id)
      return measureInChild(root, id, run.state === 'active', signal)
    },
    open,
    async decide(id, findingIds, decision, reason, kind) {
      const { recorded, suggestions } = await decideFindings(db, { run: finished(id), repo, root }, findingIds, decision, reason, kind, { origin: 'tui' })
      return [...recorded.split('\n'), ...(suggestions.length ? ['Dismissed on two or more PRs now: `reviewkit status --verbose` shows the suggested non-findings entry'] : [])]
    },
    async recordCheck(id, checkId, status, note) {
      const saved = recordCheckResult(db, finished(id), checkId, status, note, { origin: 'tui' })
      return [`run ${id}: ${saved.id} recorded as ${saved.status}${saved.note ? ` (${saved.note})` : ''}`]
    },
    targets() {
      // Every target with a run, whatever state its runs are in: interrupted only (a headless lease ran out) or
      // cancelled only, too, so x, F and R reach an interrupted run and a cancelled review stays listed.
      const counts = new Map(finishedRuns(db, repo).map((run) => [run.id, run.findingCount]))
      const prs = (db.prepare('SELECT DISTINCT pr FROM runs WHERE repo = ?').all(repo) as { pr: number }[]).map((row) => row.pr)
      return prs.map((pr): TargetSummary => {
        const runs = runsOf(db, repo, pr).map((run) => {
          const last = actionsOf(db, run).at(-1)
          return { ...summaryOf({ ...run, findingCount: counts.get(run.id) ?? 0 }, db), ...(last ? { lastAction: { text: actionText(last), via: originText(last), at: last.at } } : {}) }
        })
        // Counting needs no finding's details: they aren't joined here.
        const { view, findings } = mergedOf(pr, { details: false })
        const reviewed = view.runs.some((run) => run.state === 'finished')
        return {
          pr, target: runs[0].target, subject: runs[0].subject, runs,
          ...(reviewed ? { findings: findingCounts(findings) } : {}),
          lastActive: runs.map(activeAt).sort().at(-1)!,
        }
      }).sort((a, b) => b.lastActive.localeCompare(a.lastActive))
    },
    openTarget(pr) {
      const all = runsOf(db, repo, pr).reverse()
      if (!all.length) throw new Error(`reviewkit ui: no review of ${pr > 0 ? `PR #${pr}` : 'that target'} here; \`reviewkit status\` lists the reviews`)
      const { view, findings } = mergedOf(pr)
      // A finished run's count is its review's, as history lists it; one still going, what it recorded so far.
      const counted = new Map([...view.runs.map((run) => [run.id, run.findings] as const), ...finishedRuns(db, repo).filter((run) => run.pr === pr).map((run) => [run.id, run.findingCount] as const)])
      const runs = all.map((run) => {
        const activity = actionsOf(db, run).map((action): RunActivity => ({ text: actionText(action), via: originText(action), at: action.at }))
        return { ...summaryOf({ ...run, findingCount: counted.get(run.id) ?? 0 }, db), incremental: run.incremental, ...(activity.length ? { activity } : {}) }
      })
      const newest = all.filter((run) => run.state === 'finished').at(-1)
      let latest: OpenedRun | undefined
      if (newest) {
        try { latest = open(newest.id) } catch { latest = { run: summaryOf(newest, db), marks: new Map() } }
      }
      return {
        pr, target: runs[0].target, subject: runs[0].subject, runs, findings,
        codeReview: all.some((run) => profileOf(run).codeFindings),
        ...(latest ? { latest } : {}),
      }
    },
    finishRefusal: (id) => finishRefusal(db, known(id)),
    act: async (id, command) => actInChild(root, known(id).id, command),
    remove: async (pr) => {
      const runs = runsOf(db, repo, pr)
      if (!runs.length) throw new Error('that review is already gone')
      const going = runs.find((run) => removalBlock(run))
      if (going) throw new Error(removalBlock(going)!)
      // `cleanup <pr>` named outright removes a workspace another state database owns, and only this checkout's runs: the TUI asks for neither.
      const elsewhere = runs.find((run) => run.root !== root)
      if (elsewhere) throw new Error(`it also has runs in another checkout (${elsewhere.root}): delete it from there`)
      const owner = workspaceOwner(join(root, '.review', runs[0].target))
      if (owner.owner === 'foreign') throw new Error(`its workspace belongs to another state database (${owner.path})`)
      const said = await cliInChild(root, ['cleanup', pr > 0 ? String(pr) : runs[0].target, '--history'])
      if (runsOf(db, repo, pr).length) throw new Error(`not everything was removed: ${said.split('\n').map((line) => line.trim()).filter(Boolean).at(-1) ?? 'cleanup said nothing'}`)
    },
    drive: async (id, { budget, ...options } = {}) => {
      const run = known(id)
      // The checkpoint's answer first, as a person would type it: its refusal (a budget below what was used) stops here.
      if (budget) await cliInChild(root, budgetArgs(run.id, budget))
      return driveDetached(root, run.id, join(run.root, run.workspace, DRIVE_LOG), options)
    },
    handoff: async (id, { stop, ...options } = {}) => {
      const run = known(id)
      if (stop) return cliInChild(root, ['run', 'handoff', run.id, '--stop']).then(() => 'done' as const)
      return driveDetached(root, run.id, join(run.root, run.workspace, HANDOFF_LOG), { ...options, handoff: true })
    },
    handoffStatus: (id, options) => handoffStatusOf(known(id), options),
    prCodeQuestion: (id, always = false) => {
      if (prCodeAcknowledged(root)) return undefined
      if (!always && (id === undefined ? !settingOn && !executeSettingOn() : !runsPrCode(db, known(id)))) return undefined
      return prCodeQuestion(basename(root))
    },
    allowPrCode: () => acknowledgePrCode(root),
    planLoad: (host) => ({
      limit: planReviews(loadSettings()),
      running: launchedRuns(db).filter((run) => run.config?.host === host).map((run) => ({ id: run.id, where: basename(run.root) })),
    }),
    preview: async (request) => previewInChild(root, { ...request, run: known(request.run).id }),
    send: async (request, token) => { const own = { ...request, run: known(request.run).id }; return withBodyFile(own, (file) => cliInChild(root, [...sendArgs(own, file), '--confirm', token])).then(said) },
    overview: () => repoOverview(db, repo),
    // Changes when another connection commits, never for this one's own writes: those reload as they happen.
    changeMark: () => String((db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version),
    agentPrompt: (id, withReport = false) => agentPrompt(db, known(id), { withReport }),
    checkoutOf: (id) => known(id).root,
    analytics: () => repoAnalytics(db, repo),
    close: () => db.close(),
  }
}

/**
 * The run `reviewkit ui [<run|pr|target>]` opens: that run; for a PR or
 * target its newest run, finished or still going (the newest by sequence,
 * so a stale active run doesn't hide a newer review); with nothing given the
 * newest finished review in the repository. Undefined when there is none.
 */
export function initialRun(recent: RunSummary[], arg?: string, active: RunSummary[] = []): string | undefined {
  if (arg === undefined) return recent[0]?.id
  if (parseRunId(arg)) return arg
  const newest = (keep: (run: RunSummary) => boolean) => [...active, ...recent].filter(keep)
    .sort((a, b) => (parseRunId(b.id)?.seq ?? 0) - (parseRunId(a.id)?.seq ?? 0))[0]?.id
  if (/^[1-9]\d*$/.test(arg)) {
    const found = newest((run) => run.pr === Number(arg))
    if (!found) throw new Error(`reviewkit ui: PR #${arg} has no review here; \`reviewkit status ${arg}\` lists its runs`)
    return found
  }
  if (isTargetKey(arg)) {
    const found = newest((run) => run.target === arg)
    if (!found) throw new Error(`reviewkit ui: ${arg} has no review here; \`reviewkit status ${arg}\` lists its runs`)
    return found
  }
  throw new Error(`reviewkit ui: not a run, PR or target: ${arg}. usage: reviewkit ui [<run|pr>]`)
}

/**
 * `source` with everything it returns, and every error it throws, passed
 * through sanitize: the one place review text, run data, paths and messages
 * enter the screen (#124). The App wraps whatever source it is given.
 */
export function safeSource(source: ReviewSource): ReviewSource {
  const clean = <T>(read: () => T): T => {
    try {
      return sanitize(read())
    } catch (error) {
      throw new Error(safeText(error instanceof Error ? error.message : String(error)))
    }
  }
  return {
    root: safeText(source.root),
    recent: () => clean(() => source.recent()),
    active: () => clean(() => source.active()),
    open: (id) => clean(() => source.open(id)),
    progress: (id, used) => clean(() => source.progress(id, used)),
    measure: (id, signal) => {
      let measuring: Promise<Usage>
      try {
        measuring = source.measure(id, signal)
      } catch (error) {
        return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
      }
      return measuring.then(
        (usage) => sanitize(usage),
        (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
      )
    },
    decide: (id, findingIds, decision, reason, kind) => source.decide(id, findingIds, decision, reason, kind).then(
      (lines) => sanitize(lines),
      (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
    ),
    recordCheck: (id, checkId, status, note) => source.recordCheck(id, checkId, status, note).then(
      (lines) => sanitize(lines),
      (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
    ),
    targets: () => clean(() => source.targets()),
    openTarget: (pr) => clean(() => source.openTarget(pr)),
    finishRefusal: (id) => clean(() => source.finishRefusal(id)),
    act: (id, command) => {
      let acting: Promise<string[]>
      try {
        acting = source.act(id, command)
      } catch (error) {
        return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
      }
      return acting.then(
        (lines) => sanitize(lines),
        (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
      )
    },
    ...(source.remove ? {
      remove: (pr: number) => {
        try {
          return source.remove!(pr).catch((error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) })
        } catch (error) {
          return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
        }
      },
    } : {}),
    ...(source.handoff ? {
      handoff: (id: string, options?: HandoffOptions) => {
        try {
          return source.handoff!(id, options).catch((error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) })
        } catch (error) {
          return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
        }
      },
    } : {}),
    ...(source.drive ? {
      drive: (id: string, options?: DriveOptions) => {
        try {
          return source.drive!(id, options).catch((error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) })
        } catch (error) {
          return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
        }
      },
    } : {}),
    // The log lines are the agent's and the app's: cleaned like every other text the TUI draws.
    ...(source.handoffStatus ? { handoffStatus: (id: string, options?: { logs?: boolean }) => clean(() => source.handoffStatus!(id, options)) } : {}),
    ...(source.planLoad ? { planLoad: (host: Host) => clean(() => source.planLoad!(host)) } : {}),
    ...(source.prCodeQuestion ? { prCodeQuestion: (id?: string, always?: boolean) => clean(() => source.prCodeQuestion!(id, always)) } : {}),
    ...(source.allowPrCode ? { allowPrCode: () => clean(() => source.allowPrCode!()) } : {}),
    ...(source.preview ? {
      preview: (request: SendRequest) => source.preview!(request).then(
        (preview) => {
          // post and issue send safeText's text, so drawing it changes nothing: what the person sees is what is sent.
          if (safeText(preview.body) !== preview.body || safeText(preview.title ?? '') !== (preview.title ?? '')) throw new Error('the text to send has characters a terminal can\'t show: preview it with reviewkit post or issue in a shell')
          return sanitize(preview)
        },
        (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
      ),
    } : {}),
    ...(source.send ? {
      send: (request: SendRequest, token: string) => source.send!(request, token).then(
        (lines) => sanitize(lines),
        (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
      ),
    } : {}),
    ...(source.overview ? { overview: () => clean(() => source.overview!()) } : {}),
    ...(source.changeMark ? { changeMark: () => source.changeMark!() } : {}),
    ...(source.agentPrompt ? { agentPrompt: (id: string, withReport?: boolean) => clean(() => source.agentPrompt!(id, withReport)) } : {}),
    ...(source.checkoutOf ? { checkoutOf: (id: string) => source.checkoutOf!(id) } : {}),
    ...(source.analytics ? { analytics: () => clean(() => source.analytics!()) } : {}),
    close: () => source.close(),
  }
}
