/**
 * Finish a delivered review from the command line (#153, #154):
 *
 *   reviewkit run finish <run>
 *
 * A run only becomes `finished` when its `finish` stage is done, and the
 * review session does that at closeout. When the session stops after the
 * report, the run stays active for good. When nothing still needs the
 * reviewer, closeout has no questions to ask, so a person can close it here:
 * this records the finding statuses, the usage the host logs still show and
 * the final report, then marks finish done through the same stage steps a
 * session uses.
 *
 * It refuses, with one line saying why, unless the run's report is done, no
 * stage is running, no headless launcher holds it, and nothing waits for a
 * person: a pending hand-off, a manual check without a pass or skip, an
 * unfiled issue draft, or a headless draft without the reviewer's results.
 * It never posts, files issues or trims the workspace.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { hasStructuredReview } from './check-review'
import { unfiledDrafts } from './cleanup'
import { RUN_COMMANDS } from './cli'
import { checklistResults, manualCheckProblems, type ManualCheck } from './manual-checklist'
import { renderReport } from './report'
import { openRun } from './run-context'
import { parseRunId } from './runs'
import { completeStage, guardFinish } from './stage'
import { getRun, releaseForCloseout, Refused, reportDone, stagesOf, stageStep, transaction, type Db, type Run } from './state'
import { collectUsage, recordCollection, type UsageCollection } from './usage'

/** The reason the finish stage records, which `reviewkit status` shows next to it. */
export const FINISH_REASON = 'finished from the command line: nothing needed the reviewer'

/** What `finishRun` recorded. */
export interface FinishResult {
  run: Run
  /** Whether a usage collection from the host logs was saved; false when the logs had none to attribute. */
  usageRecorded: boolean
}

/**
 * Why `reviewkit run finish` would refuse this run, or undefined when it may
 * finish. Read-only, so the TUI can offer finish only when it would work, and
 * say why not otherwise. finishRun checks again under the write lock.
 */
export function finishRefusal(db: Db, run: Run): string | undefined {
  if (run.state === 'finished') return `run ${run.id} is already finished`
  if (run.state !== 'active') return `run ${run.id} is ${run.disposition ? `${run.state} (${run.disposition})` : run.state}; only an active run can be finished`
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

/** The usage the host logs attribute to the run, as closeout records it; undefined when the logs can't be read. */
export function closeoutUsage(db: Db, run: Run): UsageCollection | undefined {
  try {
    return { ...collectUsage(db, run), phase: 'closeout' }
  } catch {
    return undefined // Usage is best-effort, as at closeout: it only reads logs.
  }
}

/**
 * Finish run `id` when nothing needs the reviewer. Throws `Refused` with
 * finishRefusal's reason, or with what the final render or checks found, and
 * then changes nothing in the database.
 *
 * Everything happens in one write transaction: the checks, the final render
 * (`report --final`), the usage record, and the finish stage's begin and done
 * steps, which record the finding statuses and finish the run. A session that
 * still owns the run is taken over, as nothing of its is running: its next
 * step hears that the run is finished. Its reviewer wait, if any, ends.
 *
 * `usage` is the host-log collection to record (closeoutUsage by default);
 * it's read before the lock because parsing logs takes a while.
 */
export function finishRun(db: Db, repo: number, id: string, { usage }: { usage?: UsageCollection | null } = {}): FinishResult {
  const before = getRun(db, repo, id)
  if (!before) throw new Refused(`no run ${id} in this repository`)
  const early = finishRefusal(db, before)
  if (early) throw new Refused(early)
  const collected = usage === undefined ? closeoutUsage(db, before) : usage ?? undefined
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run) throw new Refused(`run ${id} was removed`)
    const why = finishRefusal(db, run)
    if (why) throw new Refused(why)
    releaseForCloseout(db, run.key)
    try {
      renderReport(db, repo, id, { final: true })
    } catch (error) {
      throw new Refused(`the final report doesn't render: ${(error as Error).message.split('\n')[0]}; finish it in your agent`)
    }
    stageStep(db, run.key, 'begin', 'finish')
    const usageRecorded = Boolean(collected?.summary)
    if (collected?.summary) recordCollection(db, run, collected, { diffBytes: diffBytesOf(run) })
    const after = completeStage(db, getRun(db, repo, id)!, run.root, 'finish', { reason: FINISH_REASON })
    return { run: after, usageRecorded }
  })
}

function diffBytesOf(run: Run): number | undefined {
  try {
    const meta = JSON.parse(readFileSync(join(run.root, run.workspace, 'meta.json'), 'utf8')) as { diffBytes?: unknown }
    return typeof meta.diffBytes === 'number' ? meta.diffBytes : undefined
  } catch { return undefined }
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals }: Args): void {
  const [id] = positionals
  if (positionals.length !== 1 || !parseRunId(id)) usageError(`usage: reviewkit ${RUN_COMMANDS.finish.usage}`)
  const { db, repo } = openRun(id)
  try {
    const { usageRecorded } = finishRun(db, repo, id)
    console.log(`run ${id}: finished. Finding statuses ${usageRecorded ? 'and usage ' : ''}recorded; \`reviewkit report ${id} --show\` prints the report`)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit run finish refused: ${error.message}`)
    process.exitCode = 1
  } finally { db.close() }
}
