/**
 * Reviews that were delivered but never finished (#153).
 *
 * A run becomes `finished` only when its `finish` stage is done, and closeout
 * waits for the reviewer. The usual flow is "review PR N", read the report,
 * walk away: the run then stayed active for good. This module settles those
 * runs, in two places:
 *
 * - **On delivery** (`settleDelivery`): once an interactive run's report and
 *   hand-off are done, and only closeout is left, it is finished at once
 *   (final report, usage, finding statuses), through `run finish`'s path. No
 *   session closes a run out any more (#158), so nothing waits for one: a
 *   pending hand-off line is finished as not done. Only a final report that
 *   doesn't render leaves the run waiting, with that reason. A person's
 *   later tasks (manual check results, issue drafts, a requested post) don't
 *   make a run wait (#158): `closeout` and the TUI list them, and `reviewkit
 *   manual`, `issue` and `post` do them on the finished run. A headless draft
 *   waits for a person to read and finish it (`run finish`, the TUI's F).
 * - **In a sweep** (`sweepRuns`), at `run start`, `reviewkit cleanup` and in
 *   `doctor`'s listing: a delivered run left over is settled the same way,
 *   and a run that waited or sat idle past the cutoff, or whose PR closed or
 *   moved to a new head, is settled for good. A delivered review or headless
 *   draft is finished with what it left undone; anything else is abandoned as
 *   `stale`.
 *
 * Nothing here posts, files issues or trims a workspace.
 */
import { closeoutLeft, finishRefusal, leftUndone } from './finish-refusal'
import { finishRun, type FinishOptions } from './run-finish'
import { DEFAULT_UNFINISHED_DAYS } from './settings'
import { short } from './target'
import { allRows, type Db } from './db'
import { getRun, lastActivityAt, reportDone, stagesOf, type Run } from './run-records'
import { abandonRun, markDeliveredWaiting, Refused } from './run-lifecycle'

/** The reason the finish stage records when the run finished as soon as it was delivered. */
export const AUTO_FINISH_REASON = 'finished on delivery'
/** What a delivered run waits for when the final render refused its finish. */
export const RENDER_WAIT = 'the final report does not render'

const DAY_MS = 86_400_000

/** What settling did to a run, or, in a dry run, would do. */
export interface Settled {
  run: Run
  outcome: 'finished' | 'waiting' | 'abandoned'
  /** In words: what it waits for, why it finished, or why it went stale. */
  reason: string
}

export { closeoutLeft }

/**
 * Settle a run that was just delivered, or that sits delivered: finish it,
 * with what it left undone. Undefined, changing nothing, when more than
 * closeout is left (a hand-off still to run, a stage running, no report yet)
 * or the run isn't an active interactive one. A finish the final render
 * refuses leaves the run waiting, with RENDER_WAIT and the reason.
 *
 * `usage` is passed to finishRun: the host-log collection to record.
 */
export function settleDelivery(db: Db, repo: number, id: string, { usage }: Pick<FinishOptions, 'usage'> = {}): Settled | undefined {
  const run = getRun(db, repo, id)
  if (!run || !closeoutLeft(db, run)) return undefined
  try {
    const { run: after, undone } = finishRun(db, repo, id, { usage, reason: AUTO_FINISH_REASON })
    return { run: after, outcome: 'finished', reason: undone ? `left undone: ${undone}` : 'delivered' }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    // Something changed under the lock (a stage began, the run was settled): leave it as it is now.
    const now = getRun(db, repo, id)
    if (!now || !closeoutLeft(db, now) || !/doesn't render/.test(error.message)) return undefined
    const reason = `${RENDER_WAIT}: ${error.message.replace(/^the final report doesn't render: /, '')}`
    const after = markDeliveredWaiting(db, run.key, reason)
    return after && { run: after, outcome: 'waiting', reason }
  }
}

export interface SweepOptions {
  /**
   * The repository's open PRs and their heads, when GitHub was asked (an
   * empty head: unknown). Undefined when it wasn't: then only age counts, and
   * no run is settled for a closed or moved PR.
   */
  open?: ReadonlyMap<number, string>
  /** The cutoff, in days: DEFAULT_UNFINISHED_DAYS unless the settings say otherwise. */
  days?: number
  now?: number
  /** Say what would be settled, changing nothing. */
  dryRun?: boolean
  /** The host-log usage to record on each run finished (closeoutUsage by default; null records none). Tests pass null. */
  usage?: UsageFor
  /** Told of a run that couldn't be settled; the sweep goes on with the next. */
  onError?: (run: Run, error: Error) => void
}

type UsageFor = FinishOptions['usage'] | ((run: Run) => FinishOptions['usage'])

/** How long nothing has happened to `run`, in ms: since its wait began, else since its newest stage step. */
function idleFor(db: Db, run: Run, now: number): number {
  const last = Date.parse(lastActivityAt(db, run.key))
  const waited = run.waitingFor && run.waitingSince ? Date.parse(run.waitingSince) : NaN
  return now - (Number.isNaN(waited) ? last : Math.max(last, waited))
}

/**
 * Why `run` has gone stale, or undefined while it hasn't: its PR closed or
 * moved to a new head while nothing of the run runs, or it has waited or sat
 * idle `days` or longer. Read-only.
 */
export function staleReason(db: Db, run: Run, { open, days = DEFAULT_UNFINISHED_DAYS, now = Date.now() }: Pick<SweepOptions, 'open' | 'days' | 'now'> = {}): string | undefined {
  const idle = idleFor(db, run, now)
  if (run.pr > 0 && open && !stagesOf(db, run.key).some(({ state }) => state === 'running')) {
    if (!open.has(run.pr)) return `PR #${run.pr} is closed`
    const head = open.get(run.pr)
    // A run waiting for the reviewer's results or answer keeps them coming: only the day cutoff settles it.
    if (head && head !== run.head && run.waitingFor !== 'reviewer') return `PR #${run.pr} moved on to ${short(head)}`
  }
  if (!(idle >= days * DAY_MS)) return undefined
  const span = `${Math.floor(idle / DAY_MS)} day${Math.floor(idle / DAY_MS) === 1 ? '' : 's'}`
  return run.waitingFor === 'confirmation' ? `its estimate waited ${span} for confirmation`
    : run.waitingFor === 'budget' ? `its spent budget waited ${span} for a decision`
    : run.waitingFor ? `it waited ${span} for the reviewer`
    : `nothing happened to it for ${span}`
}

/**
 * Settle the repository's runs that would otherwise stay active for good, in
 * age order. For each active run (a headless launcher's claim excepted):
 *
 * - stale (staleReason): a delivered review or a published headless draft is
 *   finished, with what it left undone; one whose final report won't render,
 *   and anything not delivered (an estimate never confirmed, a review that
 *   never reached its report), is abandoned as `stale`.
 * - else, when only closeout is left: settleDelivery. A run already waiting
 *   on its final render isn't tried again.
 *
 * Returns what changed (or, in a dry run, would change).
 */
export function sweepRuns(db: Db, repo: number, options: SweepOptions = {}): Settled[] {
  const { dryRun = false } = options
  const usageOf = (run: Run) => typeof options.usage === 'function' ? options.usage(run) : options.usage
  const active = allRows<{ id: string }>(db.prepare("SELECT id FROM runs WHERE repo = ? AND state = 'active' AND headless_lease_until IS NULL ORDER BY created_at, key"), repo)
  const settled: Settled[] = []
  for (const { id } of active) {
    const run = getRun(db, repo, id)
    if (!run || run.state !== 'active' || run.headlessLeaseUntil !== undefined) continue
    // One run that can't be read or settled leaves the others to be settled.
    try {
      const stale = staleReason(db, run, options)
      const outcome = stale ? settleStale(db, repo, run, stale, dryRun, usageOf(run)) : settleIdle(db, repo, run, dryRun, usageOf(run))
      if (outcome) settled.push(outcome)
    } catch (error) {
      options.onError?.(run, error as Error)
    }
  }
  return settled
}

/** A stale run settled for good: finished when it was delivered, else abandoned as stale. */
function settleStale(db: Db, repo: number, run: Run, why: string, dryRun: boolean, usage: FinishOptions['usage']): Settled | undefined {
  const delivered = run.waitingFor !== 'confirmation' && reportDone(db, run.key) &&
    stagesOf(db, run.key).find(({ stage }) => stage === 'finish')?.state !== 'done'
  const abandon = (detail: string): Settled => {
    if (!dryRun) abandonRun(db, run.key, 'stale', detail)
    return { run: dryRun ? run : getRun(db, repo, run.id) ?? run, outcome: 'abandoned', reason: detail }
  }
  if (!delivered) return abandon(why)
  const finished = (left: string | undefined) => left ? `finished as stale (${why}); left undone: ${left}` : `finished as stale (${why})`
  if (dryRun) return { run, outcome: 'finished', reason: finished(leftUndone(db, run)) }
  try {
    const { run: after, undone } = finishRun(db, repo, run.id, { usage, reason: `finished as stale (${why})`, stale: true })
    return { run: after, outcome: 'finished', reason: finished(undone) }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return abandon(`${why}; it could not be finished: ${error.message}`)
  }
}

/** A run that isn't stale: settled on delivery when only closeout is left of it, unless it already waits on its final render. */
function settleIdle(db: Db, repo: number, run: Run, dryRun: boolean, usage: FinishOptions['usage']): Settled | undefined {
  if (!closeoutLeft(db, run)) return undefined
  // A finish the final render refused: trying again each sweep would only refuse again.
  if (run.waitingFor === 'reviewer' && run.waitingReason?.startsWith(RENDER_WAIT)) return undefined
  if (dryRun) return finishRefusal(db, run) ? undefined : { run, outcome: 'finished', reason: leftUndone(db, run) ? `left undone: ${leftUndone(db, run)}` : 'delivered' }
  return settleDelivery(db, repo, run.id, { usage })
}

/** One line per settled run, as cleanup and run start print them. */
export function describeSettled({ run, outcome, reason }: Settled, dryRun = false): string {
  const verb = outcome === 'finished' ? (dryRun ? 'would finish' : 'finished') : outcome === 'waiting' ? (dryRun ? 'would wait for you' : 'waiting for you') : (dryRun ? 'would abandon as stale' : 'abandoned as stale')
  return `run ${run.id}: ${verb}: ${reason}`
}
