/**
 * The run progress screen's view model (#124): a run's stages, budget and
 * revert check as the state database records them, turned into the words and
 * tones the screen draws. Pure: no terminal, no database, no clock (callers
 * pass `now`). source.ts reads the database into a RunProgress.
 */
import type { BudgetState, Decision } from '../review/budget'
import type { RunState, Stage, StageState } from '../review/runs'
import { formatTokens } from '../review/usage-format'
import type { Tone } from './model'
import type { RunSummary } from './source'

export interface StageProgress {
  stage: Stage
  state: StageState
  /** Why it was skipped, or what failed. */
  reason?: string
  startedAt?: string
  endedAt?: string
  model?: string
  /** Why a stage meant for a subagent ran inline. */
  inlineReason?: string
  /** Pending in a run still going: its prerequisites not yet done or skipped (runs.ts PREREQUISITES). */
  waitingOn: Stage[]
  /** Pending or failed, and allowed to begin (again) now. */
  ready: boolean
  /** What the run's profile says about this stage (profiles.ts), e.g. a Lite run's single pass. */
  note?: string
  /**
   * Its recorded attempts (timings.ts, #152), when there were more than one:
   * how many, the ended ones' time summed, and when the one still running began.
   */
  attempts?: { count: number; ms: number | null; runningSince?: string }
  /** Script work inside it (render, checks, usage), when recorded. */
  scriptMs?: number
}

export interface BudgetProgress {
  /** The soft input-token budget, or null for none. */
  tokens: number | null
  /**
   * The input tokens the budget is checked against, as `checkpoint()` in budget.ts does:
   * while the run is active with a budget, only a fresh measurement of the host logs;
   * otherwise the measurement, else the count the run recorded at its last stage boundary.
   */
  used: number | null
  /** Whether `used` comes from a measurement this screen made, rather than the recorded count. */
  measured: boolean
  /** The count `checkpoint()` recorded at the run's last stage boundary (run_budgets.used), or null. */
  recorded: number | null
  state: BudgetState
  decision: Decision | null
  /**
   * A checkpoint is due: `assess` says the interactive reviewer must choose. `reviewkit next`
   * and `work` run `checkpoint()` on every call, running stages or not, and ask then.
   */
  checkpoint: boolean
  optionalPending: Stage[]
}

export type RevertState = 'off' | 'waiting' | 'running' | 'done' | 'not run'

export interface RevertProgress {
  state: RevertState
  text: string
}

/** One read of a run in progress: what `reviewkit status <run>` shows, with its budget and revert check. */
export interface RunProgress {
  run: RunSummary
  /** `interrupted` too when a headless run's lease ran out, as `status` reports it. */
  state: RunState
  mode: 'interactive' | 'headless'
  /** Active only: analyzing (a stage running), ready (one may begin), waiting (for a person), draft (a headless draft). */
  activity?: 'analyzing' | 'ready' | 'waiting' | 'draft'
  waitingFor?: string
  /** What it waits for, in words ("the headless draft is ready to finish"), when the CLI recorded it (#153). */
  waitingReason?: string
  /**
   * Active and interactive, with no session holding it and no stage ever
   * begun: `run start` set it up, and nothing runs it (until #161, only the
   * headless launcher runs a review). Nothing will move.
   */
  unclaimed?: boolean
  disposition?: string
  dispositionDetail?: string
  dispositionAt?: string
  createdAt: string
  finishedAt: string | null
  stages: StageProgress[]
  budget: BudgetProgress
  revert: RevertProgress
  /** run start's time and all script work, when the run recorded them (timings.ts, #152). */
  setupMs?: number
  scriptMs?: number
}

/** What measuring the host logs found: `status --verbose`'s input-token total, and why it may be short. */
export interface Usage {
  used: number | null
  gaps: string[]
  /** Input tokens per stage, as `status --verbose` attributes the host logs' calls ("setup" and "other" too), with their calls and models. */
  stages?: Record<string, StageUsage>
}

export interface StageUsage { tokens: number; calls: number; models: string[] }

/** The run has stopped changing: polling it again shows nothing new. */
export const settled = (progress: Pick<RunProgress, 'state'>): boolean => progress.state === 'finished' || progress.state === 'abandoned'

/** "12s", "3m 05s", "1h 02m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

const at = (iso: string | null | undefined): number | undefined => {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isNaN(t) ? undefined : t
}

/**
 * When the review's work ended (#153): its delivery (the hand-off's end when it
 * ran, else the report's) plus closeout's own time once that ran. Undefined
 * before the report is done. The days a run waited for closeout don't count.
 */
export function deliveredAt(progress: Pick<RunProgress, 'stages'>): number | undefined {
  const stage = (name: string) => progress.stages.find((s) => s.stage === name)
  const done = (name: string) => (stage(name)?.state === 'done' ? at(stage(name)!.endedAt) : undefined)
  if (done('report') === undefined) return undefined
  const end = done('handoff') ?? done('report')!
  const finish = stage('finish')
  const [began, ended] = [at(finish?.startedAt), at(finish?.endedAt)]
  return finish?.state === 'done' && began !== undefined && ended !== undefined ? end + Math.max(0, ended - began) : end
}

/**
 * How long the run has taken: to now while it works, to its delivery while
 * only closeout is left (however long that waits), to the end of its work
 * once finished, to its end once it stopped.
 */
export function runElapsed(progress: RunProgress, now: number): string {
  const start = at(progress.createdAt)
  if (start === undefined) return '-'
  const going = progress.state === 'active' || progress.state === 'preparing'
  // Closeout begun after a wait: the review's time, then closeout's so far, not the days between.
  const finish = progress.stages.find((s) => s.stage === 'finish')
  const delivered = deliveredAt(progress)
  if (going && finish?.state === 'running' && delivered !== undefined && at(finish.startedAt) !== undefined) {
    return duration(delivered - start + Math.max(0, now - at(finish.startedAt)!))
  }
  const end = progress.state === 'finished' ? deliveredAt(progress) ?? at(progress.finishedAt) ?? now
    : going ? (progress.run.deliveredAt ? deliveredAt(progress) ?? now : now)
    : at(progress.finishedAt) ?? at(progress.dispositionAt) ?? now
  return duration(end - start)
}

/** Every attempt's time: the ended ones', and the running one's so far. Null when none is known. */
export function attemptsMs(attempts: NonNullable<StageProgress['attempts']>, now: number): number | null {
  const since = at(attempts.runningSince)
  const running = since === undefined ? null : Math.max(0, now - since)
  return attempts.ms === null && running === null ? null : (attempts.ms ?? 0) + (running ?? 0)
}

/** A stage's time: running so far, or from begin to end. Blank for a stage that never began. */
export function stageElapsed(stage: StageProgress, now: number): string {
  const start = at(stage.startedAt)
  if (start === undefined) return ''
  if (stage.state === 'running') return duration(now - start)
  const end = at(stage.endedAt)
  return end === undefined ? '' : duration(end - start)
}

export const STAGE_TONE: Record<StageState, Tone | 'muted' | 'accent' | undefined> = {
  pending: undefined, running: 'accent', done: 'good', skipped: 'muted', failed: 'bad',
}

/** What follows a stage's state on its row: the skip reason, the failure, what it waits for, the model that did it. */
export function stageDetail(stage: StageProgress): string {
  const parts: string[] = []
  switch (stage.state) {
    case 'skipped':
    case 'failed':
      parts.push(stage.reason ?? (stage.state === 'failed' ? 'Stage failed' : 'no reason recorded'))
      break
    case 'pending':
      parts.push(stage.ready ? 'ready to begin' : stage.waitingOn.length ? `after ${stage.waitingOn.join(', ')}` : 'not begun')
      break
    case 'done':
      if (stage.model) parts.push(stage.model)
      if (stage.inlineReason) parts.push(`ran inline: ${stage.inlineReason}`)
      break
    case 'running':
      break
  }
  if (stage.note && (stage.state === 'pending' || stage.state === 'running')) parts.push(stage.note)
  return parts.join(' · ')
}

/** Setup's and script work's time, after the run's own (#152): blank when neither was recorded. */
export function timingSuffix(progress: Pick<RunProgress, 'setupMs' | 'scriptMs'>): string {
  return [
    progress.setupMs === undefined ? '' : `setup ${duration(progress.setupMs)}`,
    progress.scriptMs === undefined ? '' : `scripts ${duration(progress.scriptMs)}`,
  ].filter(Boolean).map((part) => ` · ${part}`).join('')
}

/** The line under the title: where the run is, and how long it has taken. */
export function runLine(progress: RunProgress, now: number): { text: string; tone: Tone | 'accent' } {
  const line = stateLine(progress, now)
  return { ...line, text: line.text + timingSuffix(progress) }
}

function stateLine(progress: RunProgress, now: number): { text: string; tone: Tone | 'accent' } {
  const elapsed = runElapsed(progress, now)
  const running = progress.stages.filter((s) => s.state === 'running').map((s) => s.stage)
  const ready = progress.stages.filter((s) => s.ready).map((s) => s.stage)
  switch (progress.state) {
    case 'finished':
      return { text: `Finished in ${elapsed}`, tone: 'good' }
    case 'abandoned':
      if (progress.disposition === 'stale') return { text: `Expired: ${progress.dispositionDetail ?? 'left waiting or idle too long'}`, tone: 'warn' }
      return { text: `Stopped after ${elapsed}: ${progress.disposition ?? 'abandoned'}${progress.dispositionDetail ? ` (${progress.dispositionDetail})` : ''}`, tone: 'bad' }
    case 'interrupted':
      return { text: `Interrupted after ${elapsed}${progress.dispositionDetail ? `: ${progress.dispositionDetail}` : ''}${progress.run.drive === 'resume' ? ' · R runs it again' : ''}`, tone: 'warn' }
    case 'preparing':
      return { text: `Preparing the workspace · ${elapsed}`, tone: 'accent' }
    case 'active':
      // Its estimate's confirmation first: such a run is also one nothing runs yet, and R confirms it (#161).
      if (progress.activity === 'waiting' && progress.waitingFor === 'confirmation') return { text: `Waiting for you: ${progress.waitingReason ?? 'confirm the estimate'}; ${progress.run.drive === 'confirm' ? 'R confirms and runs it, ' : ''}x cancels it · ${elapsed}`, tone: 'warn' }
      // Stopped at its budget checkpoint (#161): its launcher left it for you, and R answers it.
      if (progress.waitingFor === 'budget') return { text: `Waiting for you: budget spent, optional work left; ${progress.run.drive === 'budget' ? 'R answers it, ' : ''}x cancels it · ${elapsed}`, tone: 'warn' }
      if (progress.unclaimed) return { text: `Not started: nothing runs this review · ${elapsed}`, tone: 'warn' }
      if (progress.activity === 'draft') return { text: `Headless draft ready: F finishes it · ${elapsed}`, tone: 'accent' }
      // Delivered (#153): closeout is all that's left, and it waits for you, never shown as running.
      if (progress.run.deliveredAt) return { text: `Delivered in ${elapsed} · waiting for you: ${progress.waitingReason ?? 'closeout'}`, tone: 'warn' }
      if (progress.activity === 'waiting') return { text: `Waiting for you${progress.waitingReason ? `: ${progress.waitingReason}` : ''}; x cancels it · ${elapsed}`, tone: 'warn' }
      if (running.length) return { text: `Running ${running.join(', ')} · ${elapsed}`, tone: 'accent' }
      // A run a launcher ran before, between stages with none now: its checkpoint was answered in a terminal.
      if (progress.run.drive === 'resume') return { text: `Stopped between stages: nothing runs it now; R runs it on · ${elapsed}`, tone: 'warn' }
      if (progress.budget.checkpoint) return { text: `Budget checkpoint: optional work waits for your answer · ${elapsed}`, tone: 'warn' }
      return { text: `${ready.length ? `Next: ${ready.join(', ')}` : 'Between stages'} · ${elapsed}`, tone: 'accent' }
  }
}

/**
 * The tokens line: what the run used against its soft budget. `measuredAgo` is
 * how long ago this screen last read the host logs, when it has. A count the
 * run recorded is labelled so, never as measured.
 */
export function tokensLine(budget: BudgetProgress, gaps: string[], measuredAgo?: number): { text: string; tone?: Tone } {
  const tokens = budget.tokens === null ? '' : formatTokens(budget.tokens)
  const when = measuredAgo === undefined ? '' : ` · ${budget.measured ? 'measured' : 'checked'} ${duration(measuredAgo)} ago`
  const used = budget.used === null ? undefined : `~${formatTokens(budget.used)}${budget.measured ? '' : ' (last recorded)'}`
  // Nothing measured: before the first read of the logs, or what that read found missing (collectUsage's gaps).
  const unknown = measuredAgo === undefined ? 'not measured yet' : (gaps[0]?.replace(/\.$/, '') ?? 'no usage in the host logs yet')
  const recorded = budget.used === null && budget.recorded !== null ? ` · last recorded ~${formatTokens(budget.recorded)}` : ''
  switch (budget.state) {
    case 'none':
      return { text: `${used ? `${used} input tokens` : unknown} · no token budget${used ? '' : recorded}${when}` }
    case 'unmeasured':
      return { text: `? of ${tokens} input tokens · ${unknown}${recorded}${when}` }
    case 'within':
      return { text: `${used} of ${tokens} input tokens · within the soft budget${when}`, tone: 'good' }
    case 'spent': {
      const next = budget.decision === 'continue' ? '; continued past it'
        : budget.decision === 'finish' ? '; optional work stopped'
        : budget.checkpoint ? '; optional work waits for your answer'
        : ''
      return { text: `${used} of ${tokens} input tokens · budget spent${next}${when}`, tone: budget.decision ? 'warn' : 'bad' }
    }
  }
}

export const REVERT_TONE: Record<RevertState, Tone | 'muted' | 'accent'> = {
  off: 'muted', waiting: 'muted', 'not run': 'muted', running: 'accent', done: 'good',
}

/**
 * What to do about a run nothing runs (#161): the TUI only follows a review,
 * so say at once that nothing will start rather than look busy, and that R
 * runs it with the person's own agent.
 */
export function unclaimedLines(progress: RunProgress): string[] {
  if (progress.state !== 'active' || !progress.unclaimed) return []
  return [
    'Nothing runs this review yet, so no stage will start: this screen only follows a review.',
    progress.waitingFor === 'confirmation'
      ? `R confirms its estimate and runs it with your own Claude Code or Codex (reviewkit run drive ${progress.run.id} --confirm); x cancels it, keeping its work.`
      : `R runs it with your own Claude Code or Codex (reviewkit run drive ${progress.run.id}); x cancels it, keeping its work.`,
  ]
}

/** What to do about a delivered run waiting for you, under its status line, where it wraps (#153). */
export function deliveredLines(progress: RunProgress): string[] {
  if (progress.state !== 'active' || !progress.run.deliveredAt) return []
  return [progress.waitingReason
    ? `Closeout couldn't finish it: ${progress.waitingReason}. F tries again; x cancels it, keeping its work.`
    : 'Only closeout is left: F finishes it.']
}

/**
 * The budget checkpoint: what it waits for and how to answer it. No session
 * asks it any more (#158): an interactive run's checkpoint waits for a
 * person, and a headless run's is decided by its `budget.headless` policy, so
 * it never shows. A run ReviewKit drives stops there (#161), and R answers
 * it; any other run's is answered with the commands.
 */
export function checkpointLines(progress: RunProgress): string[] {
  const { budget, run } = progress
  const parked = progress.state === 'active' && progress.waitingFor === 'budget'
  if (!budget.checkpoint && !parked) return []
  const left = run.budget?.left ?? budget.optionalPending
  return [
    `Budget checkpoint: spent with optional work left${left.length ? ` (${left.join(', ')})` : ''}.`,
    run.drive === 'budget'
      ? `R raises the budget and runs it on, or stops optional work and runs it to the report. Another amount: \`reviewkit budget ${run.id} --continue <tokens>\`, then R.`
      : `Continue with \`reviewkit budget ${run.id} --continue <tokens>\`, or stop optional work with \`reviewkit budget ${run.id} --finish\`.`,
  ]
}
