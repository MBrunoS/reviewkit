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
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { RUN_COMMANDS } from './cli'
import { finishRefusal } from './finish-refusal'
import { renderReport } from './report'
import { openRun } from './run-context'
import { parseRunId } from './runs'
import { completeStage } from './stage'
import { getRun, releaseForCloseout, Refused, stageStep, transaction, type Db, type Run } from './state'
import { collectUsage, recordCollection, type UsageCollection } from './usage'

/** The reason the finish stage records, which `reviewkit status` shows next to it. */
export const FINISH_REASON = 'finished from the command line: nothing needed the reviewer'

/** What `finishRun` recorded. */
export interface FinishResult {
  run: Run
  /** Whether a usage collection from the host logs was saved; false when the logs had none to attribute, or the record already stored was kept. */
  usageRecorded: boolean
}

export { finishRefusal }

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
    // The final render publishes files the database's rollback can't take back: put them back as they were if anything after it refuses.
    const ws = join(run.root, run.workspace)
    const published = snapshot(ws)
    try {
      try {
        renderReport(db, repo, id, { final: true })
      } catch (error) {
        throw new Refused(`the final report doesn't render: ${(error as Error).message.split('\n')[0]}; finish it in your agent`)
      }
      stageStep(db, run.key, 'begin', 'finish')
      // recordCollection keeps a stored record that the new collection would make worse (preferStored): then nothing new was saved.
      const usageRecorded = Boolean(collected?.summary) && recordCollection(db, run, collected!, { diffBytes: diffBytesOf(run) }) === collected
      const after = completeStage(db, getRun(db, repo, id)!, run.root, 'finish', { reason: FINISH_REASON })
      return { run: after, usageRecorded }
    } catch (error) {
      restore(ws, published)
      throw error
    }
  })
}

/** The files `report --final` publishes (report.ts publish). */
const FINAL_FILES = ['report.md', 'review.json', 'checklist.md'] as const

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
