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
import { requireHumanConfirmation } from './report'
import type { StageAction } from './runs'
import { leaseExpired, Refused, reportDone, stagesOf, type Db, type Run } from './state'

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
 * Why `reviewkit run finish` would refuse this run, or undefined when it may
 * finish. Read-only, so the TUI can offer finish only when it would work, and
 * say why not otherwise. finishRun checks again under the write lock.
 */
export function finishRefusal(db: Db, run: Run): string | undefined {
  if (run.state === 'finished') return `run ${run.id} is already finished`
  if (run.state !== 'active') return `run ${run.id} is ${run.disposition ? `${run.state} (${run.disposition})` : run.state}; only an active run can be finished`
  if (leaseExpired(run)) return `run ${run.id}'s headless launcher stopped before it published its draft, so the run was interrupted; resume it in your agent, or cancel it`
  if (run.headlessLeaseUntil !== undefined) return `the headless launcher still holds run ${run.id}; wait for it to publish its draft, or cancel the run`
  if (run.waitingFor === 'confirmation') return `run ${run.id} is waiting for its estimate to be confirmed; it has no report to finish`
  if (!reportDone(db, run.key)) return `run ${run.id} has no finished report yet; resume it in your agent, or cancel it`
  const stages = stagesOf(db, run.key)
  const running = stages.filter(({ state }) => state === 'running').map(({ stage }) => stage)
  if (running.length) return `${running.join(', ')} ${running.length === 1 ? 'is' : 'are'} still running in run ${run.id}; let the session finish it, or cancel the run`
  const handoff = stages.find(({ stage }) => stage === 'handoff')
  if (handoff && handoff.state !== 'done' && handoff.state !== 'skipped') return `run ${run.id}'s hand-off is ${handoff.state}; it needs the reviewer, so finish it in your agent`
  const finish = stages.find(({ stage }) => stage === 'finish')
  if (finish && finish.state !== 'pending') return `run ${run.id}'s finish stage is ${finish.state}; finish it in your agent`
  try { guardFinish(run, 'begin') } catch (error) { return (error as Error).message }
  return personNeeded(db, run)
}

/** What still needs the reviewer in the run's workspace: a pending hand-off, manual checks without a result, unfiled issue drafts. */
function personNeeded(db: Db, run: Run): string | undefined {
  const ws = join(run.root, run.workspace)
  // A report from before structured reports keeps its manual checks in Markdown, which can't be read reliably.
  if (!hasStructuredReview(db, run)) return `run ${run.id}'s report predates structured reports, so ReviewKit can't tell whether it still needs you; finish it in your agent`
  let prose: { header?: unknown; manualChecks?: unknown }
  try {
    prose = JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8'))
    if (!prose || typeof prose !== 'object' || Array.isArray(prose)) throw new Error('not an object')
  } catch {
    return `run ${run.id}'s report-prose.json can't be read, so ReviewKit can't tell whether it still needs you; finish it in your agent`
  }
  if (typeof prose.header === 'string' && /^\*\*Hand-off:\*\* pending/m.test(prose.header)) return `run ${run.id}'s hand-off is pending; give your agent the checklist results`
  if (prose.manualChecks !== undefined) {
    if (manualCheckProblems(prose.manualChecks).length) return `run ${run.id}'s manual checks can't be read, so ReviewKit can't tell whether they have results; finish it in your agent`
    const checklist = join(ws, 'checklist.md')
    const checks = existsSync(checklist) ? checklistResults(prose.manualChecks as ManualCheck[], readFileSync(checklist, 'utf8')) : prose.manualChecks as ManualCheck[]
    // A pass or a skip is the reviewer's answer. A fail becomes a finding, which takes the agent.
    const open = checks.filter((check) => check.result?.status !== 'pass' && check.result?.status !== 'skip')
    if (open.length) {
      const failed = open.filter((check) => check.result?.status === 'fail')
      return failed.length
        ? `manual check${failed.length === 1 ? '' : 's'} ${failed.map((check) => check.id).join(', ')} failed; your agent turns a failure into a finding, so finish it there`
        : `manual check${open.length === 1 ? '' : 's'} ${open.map((check) => check.id).join(', ')} ${open.length === 1 ? 'has' : 'have'} no result; record pass or skip in checklist.md, or finish it in your agent`
    }
  }
  const issues = join(ws, 'issues')
  if (existsSync(issues)) {
    const drafts = Object.fromEntries(readdirSync(issues).filter((name) => name.endsWith('.md')).map((name) => [name, readFileSync(join(issues, name), 'utf8')]))
    const unfiled = unfiledDrafts(drafts)
    if (unfiled.length) return `run ${run.id} has ${unfiled.length} unfiled issue draft${unfiled.length === 1 ? '' : 's'} (${unfiled.join(', ')}); your agent offers to file them`
  }
  return undefined
}
