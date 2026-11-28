/**
 * Why `reviewkit run finish` would refuse a run (#153, #154), read-only, apart
 * from run-finish.ts so a reader (the TUI) can ask without loading the CLI's
 * command table, and the finish stage's guard it shares with `stage`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasStructuredReview } from './check-review'
import { unfiledDrafts } from './cleanup'
import { checklistResults, manualCheckProblems, type ManualCheck } from './manual-checklist'
import { withRecorded } from './manual'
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
  const person = personNeeded(db, run)
  if (person) return person
  if (run.config?.post) return { message: `run ${run.id} was started with --post: closeout shows the comment and asks before posting, so finish it in your agent`, waiting: POST_WAIT }
  return undefined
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

/** What a run started with `--post` waits for once delivered: closeout shows the comment and asks before posting (#153). */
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

/** What still needs the reviewer in the run's workspace: a pending hand-off, manual checks without a result, unfiled issue drafts. */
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
  if (prose.manualChecks !== undefined) {
    if (manualCheckProblems(prose.manualChecks).length) return { message: `run ${run.id}'s manual checks can't be read, so ReviewKit can't tell whether they have results; finish it in your agent`, waiting: 'closeout in your agent (manual checks unreadable)' }
    const checklist = join(ws, 'checklist.md')
    // Results recorded with `reviewkit manual` (or the TUI's m) are the newest, and count as the reviewer's (#158).
    const checks = withRecorded(db, run, existsSync(checklist) ? checklistResults(prose.manualChecks as ManualCheck[], readFileSync(checklist, 'utf8')) : prose.manualChecks as ManualCheck[])
    // A pass or a skip is the reviewer's answer. A fail becomes a finding, which takes the agent.
    const open = checks.filter((check) => check.result?.status !== 'pass' && check.result?.status !== 'skip')
    if (open.length) {
      const failed = open.filter((check) => check.result?.status === 'fail')
      return failed.length
        ? { message: `manual check${failed.length === 1 ? '' : 's'} ${failed.map((check) => check.id).join(', ')} failed; your agent turns a failure into a finding, so finish it there`, waiting: `${plural(failed.length, 'failed manual check')} to record` }
        : { message: `manual check${open.length === 1 ? '' : 's'} ${open.map((check) => check.id).join(', ')} ${open.length === 1 ? 'has' : 'have'} no result; record pass or skip with \`reviewkit manual ${run.id} <check> --result pass|skip\` or in checklist.md, or finish it in your agent`, waiting: `${plural(open.length, 'manual check')} without a result` }
    }
  }
  const issues = join(ws, 'issues')
  if (existsSync(issues)) {
    const drafts = Object.fromEntries(readdirSync(issues).filter((name) => name.endsWith('.md')).map((name) => [name, readFileSync(join(issues, name), 'utf8')]))
    const unfiled = unfiledDrafts(drafts)
    if (unfiled.length) return { message: `run ${run.id} has ${unfiled.length} unfiled issue draft${unfiled.length === 1 ? '' : 's'} (${unfiled.join(', ')}); your agent offers to file them`, waiting: plural(unfiled.length, 'issue draft') }
  }
  return undefined
}
