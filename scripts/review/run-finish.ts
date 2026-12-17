/**
 * Finish a delivered review from the command line (#153, #154, #158):
 *
 *   reviewkit run finish <run>
 *
 * A run only becomes `finished` when its `finish` stage is done. No session
 * closes a run out any more (#158): delivery finishes an interactive review
 * at once, and a person finishes a headless draft here, or with the TUI's f.
 * This records the finding statuses, the usage the host logs still show and
 * the final report, then marks finish done through the same stage steps a
 * session used.
 *
 * It refuses, with one line saying why, unless the run's report is done, no
 * stage is running and no headless launcher holds it. Anything else it
 * finishes with what was left undone, said in the stage's reason: a
 * hand-off not done is skipped, and a pending hand-off line says it wasn't
 * done. A person's later tasks (manual check results, issue drafts, a
 * requested post) don't keep it open (#158). It never posts, files issues or
 * trims the workspace.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { finishRefusal, leftUndone } from './finish-refusal'
import { handOffLine } from './delivery'
import { renderReport } from './report'
import { openRun } from './run-context'
import { parseRunId } from './runs'
import { completeStage } from './stage'
import { transaction, type Db } from './db'
import { getRun, stagesOf, type Run } from './run-records'
import { interruptStages, releaseForCloseout, Refused, stageStep } from './run-lifecycle'
import { collectUsage, recordCollection, type UsageCollection } from './usage'
import { timed } from './timings'

/**
 * The command's usage, as cli.ts's RUN_COMMANDS lists it (a test keeps them
 * the same). Not read from there: this module is loaded by the TUI's bundle,
 * through settling a delivered run, and cli.ts loads the TUI (#153).
 */
export const FINISH_USAGE = 'run finish <run>'

/** The reason the finish stage records, which `reviewkit status` shows next to it. */
export const FINISH_REASON = 'finished from the command line'

/** What `finishRun` does beyond run finish's defaults. */
export interface FinishOptions {
  /** The host-log collection to record (closeoutUsage by default); null records none. */
  usage?: UsageCollection | null
  /** The reason the finish stage records, which status shows: FINISH_REASON by default, followed by what was left undone. */
  reason?: string
  /** A run settled as stale (#153): its running stages are failed first, so it can finish. */
  stale?: boolean
}

/** What `finishRun` recorded. */
export interface FinishResult {
  run: Run
  /** Whether a usage collection from the host logs was saved; false when the logs had none to attribute, or the record already stored was kept. */
  usageRecorded: boolean
  /** What finishing left undone, in words, or undefined. */
  undone?: string
}

export { finishRefusal }

/** The usage the host logs attribute to the run, as closeout records it; undefined when the logs can't be read. */
export function closeoutUsage(db: Db, run: Run): UsageCollection | undefined {
  try {
    // A full read of the host logs (#151): script time, recorded as such (#152).
    return { ...timed(db, run.key, 'script/usage', () => collectUsage(db, run), { stage: 'finish' }), phase: 'closeout' }
  } catch {
    return undefined // Usage is best-effort, as at closeout: it only reads logs.
  }
}

/**
 * Finish run `id`. Throws `Refused` with finishRefusal's reason, or with what
 * the final render or checks found, and then changes nothing in the database.
 *
 * Everything happens in one write transaction: the checks, settling what is
 * left undone, the final render (`report --final`), the usage record, and the
 * finish stage's begin and done steps, which record the finding statuses and
 * finish the run. Its reviewer wait, if any, ends.
 *
 * `usage` is the host-log collection to record (closeoutUsage by default);
 * it's read before the lock because parsing logs takes a while.
 */
export function finishRun(db: Db, repo: number, id: string, { usage, reason = FINISH_REASON, stale = false }: FinishOptions = {}): FinishResult {
  const before = getRun(db, repo, id)
  if (!before) throw new Refused(`no run ${id} in this repository`)
  // A stale run's running stages are failed under the lock: check the rest first.
  const early = stale && stagesOf(db, before.key).some(({ state }) => state === 'running') ? undefined : finishRefusal(db, before)
  if (early) throw new Refused(early)
  const collected = usage === undefined ? closeoutUsage(db, before) : usage ?? undefined
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run) throw new Refused(`run ${id} was removed`)
    // What was left undone, as it stood: a stage still running when the run went stale says so.
    const undone = leftUndone(db, run)
    if (stale && run.state === 'active' && run.headlessLeaseUntil === undefined) interruptStages(db, run.key, 'The run was settled as stale')
    const why = finishRefusal(db, run)
    if (why) throw new Refused(why)
    releaseForCloseout(db, run.key)
    // The final render publishes files the database's rollback can't take back: put them back as they were if anything after it refuses.
    const ws = join(run.root, run.workspace)
    const published = snapshot(ws)
    try {
      settleUndone(db, run, ws)
      try {
        renderReport(db, repo, id, { final: true })
      } catch (error) {
        throw new Refused(`the final report doesn't render: ${(error as Error).message.split('\n')[0]}`)
      }
      stageStep(db, run.key, 'begin', 'finish')
      // recordCollection keeps a stored record that the new collection would make worse (preferStored): then nothing new was saved.
      const usageRecorded = Boolean(collected?.summary) && recordCollection(db, run, collected!, { diffBytes: diffBytesOf(run) }) === collected
      const after = completeStage(db, getRun(db, repo, id)!, run.root, 'finish', { reason: undone ? `${reason}; left undone: ${undone}` : reason })
      return { run: after, usageRecorded, undone }
    } catch (error) {
      restore(ws, published)
      throw error
    }
  })
}

/**
 * What a finish leaves undone, made final (#153, #158): a hand-off stage not
 * done is skipped, and the prose's pending hand-off line says it wasn't done.
 * Called under the write lock, after `snapshot`, which puts the prose back if
 * the finish refuses.
 */
function settleUndone(db: Db, run: Run, ws: string): void {
  const handoff = stagesOf(db, run.key).find(({ stage }) => stage === 'handoff')
  if (handoff && (handoff.state === 'pending' || handoff.state === 'failed')) stageStep(db, run.key, 'skip', 'handoff', 'not done before the run was finished')
  const file = join(ws, 'report-prose.json')
  let prose: Record<string, unknown>
  try { prose = JSON.parse(readFileSync(file, 'utf8')) } catch { return } // A Markdown report, or unreadable: the render says why.
  if (typeof prose.header !== 'string' || !/^\*\*Hand-off:\*\* pending/m.test(prose.header)) return
  prose.header = prose.header.replace(/^\*\*Hand-off:\*\* pending.*$/m, '**Hand-off:** not done: the run was finished before the reviewer\'s results came in')
  writeFileSync(file, JSON.stringify(prose, null, 2) + '\n')
}

/** The files `report --final` publishes (report.ts publish), and the prose a finish may edit. */
const FINAL_FILES = ['report.md', 'review.json', 'checklist.md', 'report-prose.json'] as const

/** Each final file's contents, or null when the workspace doesn't have it. */
function snapshot(ws: string): Map<string, Buffer | null> {
  return new Map(FINAL_FILES.map((file) => {
    try { return [file, readFileSync(join(ws, file))] } catch { return [file, null] }
  }))
}

/** Puts the final files back as `snapshot` read them: rewrites the ones that were there, removes the ones that weren't. */
function restore(ws: string, saved: Map<string, Buffer | null>): void {
  for (const [file, contents] of saved) {
    if (contents === null) rmSync(join(ws, file), { force: true })
    else writeFileSync(join(ws, file), contents)
  }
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
  if (positionals.length !== 1 || !parseRunId(id)) usageError(`usage: reviewkit ${FINISH_USAGE}`)
  const { db, repo } = openRun(id)
  try {
    const { usageRecorded, undone } = finishRun(db, repo, id)
    console.log(`run ${id}: finished${undone ? ` (left undone: ${undone})` : ''}. Finding statuses ${usageRecorded ? 'and usage ' : ''}recorded; \`reviewkit report ${id} --show\` prints the report`)
    console.log(handOffLine(id))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit run finish refused: ${error.message}`)
    process.exitCode = 1
  } finally { db.close() }
}
