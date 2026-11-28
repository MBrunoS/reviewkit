/**
 * Why `reviewkit run finish` would refuse a run (#153, #154), read-only, apart
 * from run-finish.ts so a reader (the TUI) can ask without loading the CLI's
 * command table, and the finish stage's guard it shares with `stage`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasStructuredReview } from './check-review'
import { unfiledDrafts } from './cleanup'
import { manualCheckProblems } from './manual-checklist'
import { checkResults } from './manual'
import { actionsOf } from './actions'
import { requireHumanConfirmation } from './report'
import type { StageAction } from './runs'
import type { Db } from './db'
import { leaseExpired, reportDone, stagesOf, type Run } from './run-records'
import { Refused } from './run-lifecycle'

/**
 * Finish belongs to the human reviewer. A headless launch never acts on it,
 * and beginning it on a headless draft needs the reviewer's results first.
 * Every path that begins or takes over finish runs this: stage begin, work,
 * and work --adopt. Throws `Refused`.
 */
export function guardFinish(run: Run, action: StageAction): void {
  if (run.mode === 'headless' && process.env.REVIEWKIT_HEADLESS_RUN === run.id) {
    throw new Refused('headless Phase A stops after report; finish belongs to the human reviewer')
  }
  if (action === 'begin' && run.mode === 'headless' && run.headlessLeaseUntil === undefined) {
    try { requireHumanConfirmation(join(run.root, run.workspace)) } catch (error) { throw new Refused((error as Error).message) }
  }
}

/**
 * Why closeout can't run without a person, as `run finish` refuses it:
 * `message` is the one-line refusal; `waiting`, when it is something the
 * reviewer answers (a hand-off, manual checks, issue drafts), says it in a
 * few words, as a delivered run's wait shows it (#153). Without `waiting`,
 * the run can't be finished at all yet: it isn't active, not delivered, or
 * something still runs.
 */
export interface FinishBlocker {
  message: string
  waiting?: string
}

/**
 * Why `reviewkit run finish` would refuse this run, or undefined when it may
 * finish. Read-only, so the TUI can offer finish only when it would work, and
 * say why not otherwise. finishRun checks again under the write lock.
 */
export function finishRefusal(db: Db, run: Run): string | undefined {
  return finishBlocker(db, run)?.message
}

/** finishRefusal's reason, with what the reviewer is waited for when a person is needed. Read-only. */
export function finishBlocker(db: Db, run: Run): FinishBlocker | undefined {
  const state = deliveryBlocker(db, run)
  if (state) return state
  const stages = stagesOf(db, run.key)
  const handoff = stages.find(({ stage }) => stage === 'handoff')
  if (handoff && handoff.state !== 'done' && handoff.state !== 'skipped') {
    return { message: `run ${run.id}'s hand-off is ${handoff.state}; it needs the reviewer, so finish it in your agent`, waiting: `hand-off ${handoff.state}` }
  }
  const finish = stages.find(({ stage }) => stage === 'finish')
  if (finish && finish.state !== 'pending') return { message: `run ${run.id}'s finish stage is ${finish.state}; finish it in your agent`, waiting: `closeout ${finish.state}` }
  try { guardFinish(run, 'begin') } catch (error) { return { message: (error as Error).message, waiting: 'your results on the headless draft' } }
  return personNeeded(db, run)
}

/**
 * Why the run isn't a delivered review that only closeout is left of: not
 * active, held by a headless launcher, waiting for its estimate, without a
 * done report, or with a stage still running. Undefined once it is. Read-only.
 */
export function deliveryBlocker(db: Db, run: Run): FinishBlocker | undefined {
  if (run.state === 'finished') return { message: `run ${run.id} is already finished` }
  if (run.state !== 'active') return { message: `run ${run.id} is ${run.disposition ? `${run.state} (${run.disposition})` : run.state}; only an active run can be finished` }
  if (leaseExpired(run)) return { message: `run ${run.id}'s headless launcher stopped before it published its draft, so the run was interrupted; resume it in your agent, or cancel it` }
  if (run.headlessLeaseUntil !== undefined) return { message: `the headless launcher still holds run ${run.id}; wait for it to publish its draft, or cancel the run` }
  if (run.waitingFor === 'confirmation') return { message: `run ${run.id} is waiting for its estimate to be confirmed; it has no report to finish` }
  if (!reportDone(db, run.key)) return { message: `run ${run.id} has no finished report yet; resume it in your agent, or cancel it` }
  const running = stagesOf(db, run.key).filter(({ state }) => state === 'running').map(({ stage }) => stage)
  if (running.length) return { message: `${running.join(', ')} ${running.length === 1 ? 'is' : 'are'} still running in run ${run.id}; let the session finish it, or cancel the run` }
  return undefined
}

/** What a run started with `--post` asks of the person until the report is posted (#153, #158): an open task, never a reason to wait. */
export const POST_WAIT = 'post requested'

/**
 * Whether closeout is all that's left of `run` (#153): an active interactive
 * run, no headless claim, not waiting for its estimate, its report done, its
 * hand-off done or skipped, finish still pending, and nothing running.
 * Read-only: settling and the TUI decide "delivered" by it alike.
 */
export function closeoutLeft(db: Db, run: Run): boolean {
  if (run.mode !== 'interactive' || deliveryBlocker(db, run)) return false
  const stages = stagesOf(db, run.key)
  const state = (name: string) => stages.find(({ stage }) => stage === name)?.state
  const handoff = state('handoff')
  return (handoff === undefined || handoff === 'done' || handoff === 'skipped') && state('finish') === 'pending'
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * Whether ReviewKit can't tell what the run still needs, or the reviewer has
 * to answer in the session before closeout: a report from before structured
 * reports, an unreadable report-prose.json or manual checks, or a pending
 * hand-off line. Manual checks without a result, failed checks, unfiled
 * issue drafts and a requested post don't keep a run open (#158): they are
 * the person's tasks after the run (`openTasks`), done with `reviewkit
 * manual`, `issue` and `post` on the finished run.
 */
export function personNeeded(db: Db, run: Run): FinishBlocker | undefined {
  const ws = join(run.root, run.workspace)
  // A report from before structured reports keeps its manual checks in Markdown, which can't be read reliably.
  if (!hasStructuredReview(db, run)) return { message: `run ${run.id}'s report predates structured reports, so ReviewKit can't tell whether it still needs you; finish it in your agent`, waiting: 'closeout in your agent (an older report)' }
  let prose: { header?: unknown; manualChecks?: unknown }
  try {
    prose = JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8'))
    if (!prose || typeof prose !== 'object' || Array.isArray(prose)) throw new Error('not an object')
  } catch {
    return { message: `run ${run.id}'s report-prose.json can't be read, so ReviewKit can't tell whether it still needs you; finish it in your agent`, waiting: 'closeout in your agent (report-prose.json unreadable)' }
  }
  if (typeof prose.header === 'string' && /^\*\*Hand-off:\*\* pending/m.test(prose.header)) return { message: `run ${run.id}'s hand-off is pending; give your agent the checklist results`, waiting: 'hand-off pending' }
  if (prose.manualChecks !== undefined && manualCheckProblems(prose.manualChecks).length) return { message: `run ${run.id}'s manual checks can't be read, so ReviewKit can't tell whether they have results; finish it in your agent`, waiting: 'closeout in your agent (manual checks unreadable)' }
  return undefined
}

/** What a run still asks of the person after its report (#158), as `openTasks` reads it. */
export interface OpenTasks {
  /** Manual checks without a pass, fail or skip, by id. */
  checks: string[]
  /**
   * Manual checks that failed, by id: an outcome, not a task (nothing is left
   * to do about them here), said with the verdict. `tasksText` leaves them out.
   */
  failed: string[]
  /** Issue drafts in the workspace that weren't filed or declined, by file name. */
  drafts: string[]
  /** The run was started with `--post`, and the report wasn't posted or the post declined yet. */
  post: boolean
}

/**
 * What a delivered or finished run still asks of the person (#158): manual
 * checks without a result, checks that failed, issue drafts not filed, and
 * a post the run was started with `--post` for that hasn't been sent. None of
 * them keeps the run open. Read-only, and never throws: what can't be read
 * counts as nothing to do.
 */
export function openTasks(db: Db, run: Run): OpenTasks {
  const tasks: OpenTasks = { checks: [], failed: [], drafts: [], post: false }
  if (run.state !== 'active' && run.state !== 'finished') return tasks
  try {
    for (const check of checkResults(db, run)) {
      if (check.status === 'pending') tasks.checks.push(check.id)
      else if (check.status === 'fail') tasks.failed.push(check.id)
    }
  } catch { /* unreadable checks: personNeeded says so where it matters */ }
  const sent = (action: { detail: Record<string, unknown> }) => action.detail.status === 'sent'
  try {
    const issues = join(run.root, run.workspace, 'issues')
    if (existsSync(issues)) {
      const drafts = Object.fromEntries(readdirSync(issues).filter((name) => name.endsWith('.md')).map((name) => [name, readFileSync(join(issues, name), 'utf8')]))
      // A draft whose issue was filed but whose Filed: line couldn't be written counts as filed.
      // A draft you declined (`issue R <draft> --decline`) is done with too.
      const filed = new Set(actionsOf(db, run, ['issue']).filter((action) => sent(action) || action.detail.status === 'declined').map((action) => action.subject))
      tasks.drafts = unfiledDrafts(drafts).filter((name) => !filed.has(name))
    }
  } catch { /* a workspace trimmed or being written: nothing to list */ }
  try {
    tasks.post = Boolean(run.config?.post) && run.pr > 0 &&
      !actionsOf(db, run, ['post']).some((action) => (sent(action) || action.detail.status === 'declined') && (!Array.isArray(action.detail.findingIds) || action.detail.findingIds.length === 0))
  } catch { /* the action log can't be read */ }
  return tasks
}

const listed = (ids: string[]) => ids.length > 3 ? `${ids.slice(0, 3).join(', ')}…` : ids.join(', ')

/**
 * Open tasks in a few words ("1 manual check (M2) · 2 issue drafts · post
 * requested"), or undefined when there are none. Failed checks aren't tasks:
 * `failedText` says them, as an outcome.
 */
export function tasksText(tasks: OpenTasks): string | undefined {
  const list = listed
  const parts = [
    ...(tasks.checks.length ? [`${plural(tasks.checks.length, 'manual check')} (${list(tasks.checks)})`] : []),
    ...(tasks.drafts.length ? [plural(tasks.drafts.length, 'issue draft')] : []),
    ...(tasks.post ? [POST_WAIT] : []),
  ]
  return parts.length ? parts.join(' · ') : undefined
}

/** "1 manual check failed (M2)", or undefined when none did: an outcome of the review, with no command attached. */
export function failedChecksText(tasks: Pick<OpenTasks, 'failed'>): string | undefined {
  if (!tasks.failed.length) return undefined
  return `${tasks.failed.length} manual ${tasks.failed.length === 1 ? 'check' : 'checks'} failed (${listed(tasks.failed)})`
}
