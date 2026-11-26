/**
 * Where the report browser gets its data and makes its changes: the state
 * database, through the same functions the CLI commands use. Reading is what
 * `status` and `finding status` read; filing and dismissing is
 * `finding file|dismiss` (decideFindings). Never report.md.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assess, budgetRowOf, measureFromLogs, tokensOf } from '../review/budget'
import { reviewProblems } from '../review/check-review'
import { decideFindings } from '../review/findings'
import { runStatus } from '../review/lifecycle'
import { profileOf, type RunProfile } from '../review/profiles'
import { liveJob, revertOff } from '../review/revert-job'
import { repoRoot } from '../review/run-context'
import { nextStages, parseRunId, PREREQUISITES, type RunState, type Stage } from '../review/runs'
import { DEFAULT_SETTINGS, loadSettings } from '../review/settings'
import { activeRuns, finishedRuns, getRun, leaseExpired, openRepoDb, reviewRecordOf, runDetails, stagesOf, type Db, type Run } from '../review/state'
import { isTargetKey } from '../review/target'
import { isTestingRun } from '../review/testing'
import { safeText, sanitize, type Mark, type Review } from './model'
import type { RevertProgress, RunProgress, StageProgress, Usage } from './progress'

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
  qa: boolean
  createdAt: string
  finishedAt: string | null
  findings: number
}

export interface OpenedRun {
  run: RunSummary
  /** Absent when the run kept only its Markdown report (it predates review.json). */
  review?: Review
  marks: Map<string, Mark>
}

export type Decision = 'file' | 'dismiss'

export interface ReviewSource {
  /** The checkout that `path:line` locations resolve in. */
  root: string
  recent(): RunSummary[]
  /** The runs still going, newest first. */
  active(): RunSummary[]
  open(id: string): OpenedRun
  /**
   * Where a run is: its stages, budget and revert check, read from the
   * database and its workspace. Cheap enough to poll. `used` is the latest
   * `measure`, which the budget is checked against.
   */
  progress(id: string, used?: number | null): RunProgress
  /** The input tokens the run used, from the host logs as `status --verbose` reads them. Slow: seconds apart, not every poll. */
  measure(id: string): Usage
  /** Record a decision as `finding file|dismiss` does; returns the lines that command prints. Throws when refused. */
  decide(id: string, findingIds: string[], decision: Decision, reason?: string, kind?: string): Promise<string[]>
  close(): void
}

function summaryOf(run: Run & { findingCount?: number }): RunSummary {
  return {
    id: run.id, state: run.state === 'active' && leaseExpired(run) ? 'interrupted' : run.state, pr: run.pr, target: run.target,
    subject: run.pr > 0 ? `PR #${run.pr}` : run.target, level: run.level,
    qa: isTestingRun(run), createdAt: run.createdAt, finishedAt: run.finishedAt, findings: run.findingCount ?? 0,
  }
}

/** What the run's profile says about a stage, so the screen doesn't decide from the purpose or level itself. */
function profileNote(profile: RunProfile | undefined, stage: Stage): string | undefined {
  if (!profile) return undefined
  if (profile.singlePass === stage) return 'the whole review, in one pass'
  if (profile.executeOnDemand && stage === 'execute') return 'only for an untested high-risk case'
  return undefined
}

/** The revert check: off and why, running, its saved result, or not started yet. Reads the workspace; never throws. */
function revertOf(run: Run, stages: { stage: Stage; state: string }[], settingOn: boolean): RevertProgress {
  const off = revertOff(run, settingOn)
  if (off) return { state: 'off', text: off }
  const ws = join(run.root, run.workspace)
  try {
    if (liveJob(ws)) return { state: 'running', text: "the PR's tests, with its source reverted" }
    const file = join(ws, 'revert-check.json')
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { applicable?: boolean; reason?: string; summary?: Record<string, number> }
      if (saved.applicable === false) return { state: 'done', text: `not applicable: ${saved.reason ?? 'no reason given'}` }
      const counts = Object.entries(saved.summary ?? {}).filter(([, n]) => typeof n === 'number' && n > 0).map(([verdict, n]) => `${n} ${verdict}`)
      return { state: 'done', text: counts.length ? counts.join(' · ') : 'no changed test case ran' }
    }
  } catch {
    // A result being written, or a workspace already trimmed: say nothing more than the stages do.
  }
  if (run.state !== 'active' && run.state !== 'preparing') return { state: 'not run', text: 'no result in the workspace' }
  const audit = stages.find((s) => s.stage === 'audit')?.state
  if (audit === 'pending' || audit === 'failed') return { state: 'waiting', text: 'starts before the audit' }
  return { state: 'not run', text: audit === 'skipped' ? 'no audit in this run' : `the audit is ${audit ?? 'absent'}` }
}

/** The settings' revert check switch, for runs started before it was pinned in their config. */
function revertSetting(): boolean {
  try {
    return loadSettings().stages.revertCheck
  } catch {
    return DEFAULT_SETTINGS.stages.revertCheck
  }
}

/** A run's progress, read from the database: what `status <run>` shows, `assess` for the budget (never `checkpoint`, which writes), and the revert check. */
export function progressOf(db: Db, run: Run, used: number | null | undefined, settingOn: boolean): RunProgress {
  const stages = stagesOf(db, run.key)
  const details = runDetails(db, run, stages)
  const next = nextStages(details.state, stages)
  const going = details.state === 'active' || details.state === 'preparing'
  const satisfied = (stage: Stage) => ['done', 'skipped'].includes(stages.find((s) => s.stage === stage)?.state ?? (stage === 'second-explain' || stage === 'lenses' ? 'skipped' : 'pending'))
  let profile: RunProfile | undefined
  try {
    profile = profileOf(run)
  } catch {
    profile = undefined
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
  }))
  const row = budgetRowOf(db, run.key)
  const { status } = assess({
    tokens: tokensOf(db, run), used: used ?? row?.used ?? null, decision: row?.decision ?? null, mode: run.mode,
    policy: run.config?.budget?.headless ?? 'skip-optional', stages,
  })
  return {
    run: summaryOf(run),
    state: details.state, mode: run.mode,
    ...(details.activity ? { activity: details.activity as RunProgress['activity'] } : {}),
    ...(details.waitingFor ? { waitingFor: details.waitingFor } : {}),
    ...(details.disposition ? { disposition: details.disposition } : {}),
    ...(details.dispositionDetail ? { dispositionDetail: details.dispositionDetail } : {}),
    ...(details.dispositionAt ? { dispositionAt: details.dispositionAt } : {}),
    createdAt: run.createdAt, finishedAt: run.finishedAt,
    stages: views,
    budget: {
      tokens: status.tokens, used: status.used, state: status.state, decision: status.decision,
      decisionRequired: status.decisionRequired, optionalPending: status.optionalPending,
    },
    revert: revertOf(run, stages, settingOn),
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
  return {
    root,
    recent: () => finishedRuns(db, repo).map(summaryOf),
    active: () => activeRuns(db, repo).map(summaryOf),
    progress: (id, used) => progressOf(db, known(id), used, settingOn),
    measure: (id) => measureFromLogs(db, known(id)),
    open(id) {
      const run = finished(id)
      const review = reviewOfRun(db, run)
      const marks = new Map<string, Mark>()
      for (const f of runStatus(db, run).findings) {
        if (f.decision === 'filed' || f.decision === 'dismissed') marks.set(f.findingId, { decision: f.decision, ...(f.dismissalKind ? { kind: f.dismissalKind } : {}), ...(f.reason ? { reason: f.reason } : {}) })
      }
      return { run: summaryOf(run), review, marks }
    },
    async decide(id, findingIds, decision, reason, kind) {
      const { recorded, suggestions } = await decideFindings(db, { run: finished(id), repo, root }, findingIds, decision, reason, kind)
      return [recorded, ...(suggestions.length ? ['Dismissed on two or more PRs now: `reviewkit status --verbose` shows the suggested non-findings entry'] : [])]
    },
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

/** Whether the TUI shows a run's progress rather than its report: anything not finished. */
export const inProgress = (run: Pick<RunSummary, 'state'>): boolean => run.state !== 'finished'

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
    measure: (id) => clean(() => source.measure(id)),
    decide: (id, findingIds, decision, reason, kind) => source.decide(id, findingIds, decision, reason, kind).then(
      (lines) => sanitize(lines),
      (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
    ),
    close: () => source.close(),
  }
}
