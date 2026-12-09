/**
 * Why `reviewkit run finish` would refuse a run (#153, #154), read-only, apart
 * from run-finish.ts so a reader (the TUI) can ask without loading the CLI's
 * command table, and the finish stage's guard it shares with `stage`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { unfiledDrafts } from './cleanup'
import { checkResults } from './manual'
import { actionsOf } from './actions'
import type { StageAction } from './runs'
import type { Db } from './db'
import { HANDOFF_HELD, launched, launcherHandoff, leaseExpired, reportDone, stagesOf, type Run } from './run-records'
import { Refused } from './run-lifecycle'

/**
 * Finish isn't a session's stage (#158): `reviewkit run finish`, the TUI's F,
 * delivery and the stale sweep close runs out. A headless launch never acts
 * on it. `stage begin finish` runs this; work never claims finish. Throws
 * `Refused`.
 */
export function guardFinish(run: Run, _action: StageAction): void {
  if (launched(run) && process.env.REVIEWKIT_HEADLESS_RUN === run.id) {
    throw new Refused(`a launched session stops after the report; \`reviewkit run finish ${run.id}\` finishes the ${run.mode === 'headless' ? 'draft' : 'review'}`)
  }
}

/**
 * A driven run's hand-off is its launcher's to record (#185), by the rule
 * work holds it by (`launcherHandoff`): no `stage` command begins, completes
 * or fails it. Only a skip before the report is done stays open: the plan's
 * trivial claim skips it with the rest. Throws `Refused`.
 */
export function guardHandoff(db: Db, run: Run, action: StageAction): void {
  if (!launcherHandoff(run)) return
  if (action === 'skip' && !reportDone(db, run.key)) return
  throw new Refused(`${HANDOFF_HELD}; submit the report and stop`)
}

/**
 * Why `reviewkit run finish` would refuse this run, or undefined when it may
 * finish. Read-only, so the TUI can offer finish only when it would work, and
 * say why not otherwise. finishRun checks again under the write lock.
 */
export function finishRefusal(db: Db, run: Run): string | undefined {
  return deliveryBlocker(db, run)
}

/**
 * Why the run isn't a delivered review that only closeout is left of: not
 * active, held by a launcher, waiting for its estimate, without a
 * done report, or with a stage still running. Undefined once it is. Read-only.
 */
export function deliveryBlocker(db: Db, run: Run): string | undefined {
  const resume = run.mode === 'interactive' && launched(run) ? `resume it with \`reviewkit run drive ${run.id}\`, or cancel it`
    : `cancel it with \`reviewkit run cancel ${run.id}\``
  if (run.state === 'finished') return `run ${run.id} is already finished`
  if (run.state !== 'active') return `run ${run.id} is ${run.disposition ? `${run.state} (${run.disposition})` : run.state}; only an active run can be finished`
  const output = run.mode === 'headless' ? 'published its draft' : 'released its report'
  if (leaseExpired(run)) return `run ${run.id}'s launcher stopped before it ${output}, so the run was interrupted; ${resume}`
  if (run.headlessLeaseUntil !== undefined) return `ReviewKit's launcher still holds run ${run.id}; wait for it to finish, or cancel the run`
  if (run.waitingFor === 'confirmation') return `run ${run.id} is waiting for its estimate to be confirmed; it has no report to finish. \`reviewkit run cancel ${run.id}\` cancels it`
  if (run.waitingFor === 'budget') return `run ${run.id} stopped at its budget checkpoint and has no report yet: answer it with \`reviewkit budget ${run.id} --continue <tokens>\` or \`--finish\`, then \`reviewkit run drive ${run.id}\` (R in the TUI), or cancel it`
  if (!reportDone(db, run.key)) return `run ${run.id} has no finished report yet; ${resume}`
  const running = stagesOf(db, run.key).filter(({ state }) => state === 'running').map(({ stage }) => stage)
  if (running.length) return `${running.join(', ')} ${running.length === 1 ? 'is' : 'are'} still running in run ${run.id}; let it finish, or cancel the run`
  return undefined
}

/**
 * What finishing `run` now leaves undone, in words ("handoff pending"), or
 * undefined when nothing is: a stage before finish not done or skipped, or a
 * hand-off line in the prose still pending. Read-only, never throws.
 */
export function leftUndone(db: Db, run: Run): string | undefined {
  const open = stagesOf(db, run.key).filter(({ stage, state }) => stage !== 'finish' && (state === 'running' || state === 'pending' || state === 'failed'))
    .map(({ stage, state }) => `${stage} ${state}`)
  if (!open.some((text) => text.startsWith('handoff '))) {
    try {
      const prose = JSON.parse(readFileSync(join(run.root, run.workspace, 'report-prose.json'), 'utf8')) as { header?: unknown }
      if (typeof prose?.header === 'string' && /^\*\*Hand-off:\*\* pending/m.test(prose.header)) open.push('hand-off pending')
    } catch { /* a Markdown report, or unreadable: the render says why */ }
  }
  return open.length ? open.join(', ') : undefined
}

/** What a run started with `--post` asks of the person until the report is posted (#153, #158): an open task, never a reason to wait. */
export const POST_WAIT = 'post requested'

/**
 * Whether closeout is all that's left of `run` (#153): an active interactive
 * run, no headless claim, not waiting for its estimate, its report done, its
 * hand-off done or skipped, finish still pending, and nothing running.
 * Read-only: settling and the TUI decide "delivered" by it alike. A headless
 * draft isn't delivered this way: a person finishes it, or the sweep does.
 */
export function closeoutLeft(db: Db, run: Run): boolean {
  if (run.mode !== 'interactive' || deliveryBlocker(db, run)) return false
  const stages = stagesOf(db, run.key)
  const state = (name: string) => stages.find(({ stage }) => stage === name)?.state
  const handoff = state('handoff')
  return (handoff === undefined || handoff === 'done' || handoff === 'skipped') && state('finish') === 'pending'
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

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
  } catch { /* unreadable checks: the final render says so */ }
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
