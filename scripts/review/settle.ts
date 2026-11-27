/**
 * Reviews that were delivered but never finished (#153).
 *
 * A run becomes `finished` only when its `finish` stage is done, and closeout
 * waits for the reviewer. The usual flow is "review PR N", read the report,
 * walk away: the run then stayed active for good. This module settles those
 * runs, in two places:
 *
 * - **On delivery** (`settleDelivery`): once the report and the hand-off are
 *   done, and only closeout is left, a run that needs no person is finished
 *   at once (the non-interactive part of closeout: final report, usage,
 *   finding statuses), through `run finish`'s path. One that does is marked
 *   waiting for the reviewer, with what it waits for: "hand-off pending",
 *   "2 issue drafts", "post requested".
 * - **In a sweep** (`sweepRuns`), at `run start`, `reviewkit cleanup` and in
 *   `doctor`'s listing: a delivered run left idle is settled the same way,
 *   and a run that waited or sat idle past the cutoff, or whose PR closed or
 *   moved to a new head, is settled for good. A delivered review is finished
 *   with what it left undone ("coverage limits"); anything else is abandoned
 *   as `stale`.
 *
 * Nothing here posts, files issues or trims a workspace.
 */
import { deliveryBlocker, finishBlocker } from './finish-refusal'
import { finishRun, type FinishOptions } from './run-finish'
import { DEFAULT_UNFINISHED_DAYS } from './settings'
import { short } from './target'
import {
  abandonRun, allRows, getRun, lastActivityAt, markDeliveredWaiting, Refused, reportDone, stagesOf, type Db, type Run,
} from './state'

/** The reason the finish stage records when the run finished as soon as it was delivered. */
export const AUTO_FINISH_REASON = 'finished on delivery: nothing needed the reviewer'
/** What a run started with `--post` waits for once delivered: closeout shows the comment and asks before posting. */
export const POST_WAIT = 'post requested'

const DAY_MS = 86_400_000

/** What settling did to a run, or, in a dry run, would do. */
export interface Settled {
  run: Run
  outcome: 'finished' | 'waiting' | 'abandoned'
  /** In words: what it waits for, why it finished, or why it went stale. */
  reason: string
}

/**
 * Whether closeout is all that's left of `run`: an active interactive run,
 * no headless claim, not waiting for its estimate, its report done, its
 * hand-off done or skipped, finish still pending, and nothing running.
 * Read-only.
 */
export function closeoutLeft(db: Db, run: Run): boolean {
  if (run.mode !== 'interactive' || deliveryBlocker(db, run)) return false
  const stages = stagesOf(db, run.key)
  const state = (name: string) => stages.find(({ stage }) => stage === name)?.state
  const handoff = state('handoff')
  return (handoff === undefined || handoff === 'done' || handoff === 'skipped') && state('finish') === 'pending'
}

/**
 * Settle a run that was just delivered, or that sits delivered: finish it when
 * no person is needed, else mark it waiting for the reviewer with what it
 * waits for. Undefined, changing nothing, when more than closeout is left (a
 * hand-off still to run, a stage running, no report yet) or the run isn't an
 * active interactive one. A finish the final render refuses leaves the run
 * waiting, with that reason.
 *
 * `usage` is passed to finishRun: the host-log collection to record.
 */
export function settleDelivery(db: Db, repo: number, id: string, { usage }: Pick<FinishOptions, 'usage'> = {}): Settled | undefined {
  const run = getRun(db, repo, id)
  if (!run || !closeoutLeft(db, run)) return undefined
  const wait = (reason: string): Settled | undefined => {
    const after = markDeliveredWaiting(db, run.key, reason)
    return after && { run: after, outcome: 'waiting', reason }
  }
  if (run.config?.post) return wait(POST_WAIT)
  const blocker = finishBlocker(db, run)
  if (blocker) return blocker.waiting ? wait(blocker.waiting) : undefined
  try {
    return { run: finishRun(db, repo, id, { usage, reason: AUTO_FINISH_REASON }).run, outcome: 'finished', reason: 'nothing needed the reviewer' }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    // Something changed under the lock (a stage began, the run was settled): leave it as it is now.
    const now = getRun(db, repo, id)
    if (!now || !closeoutLeft(db, now)) return undefined
    return wait(/doesn't render/.test(error.message) ? 'closeout in your agent (the final report does not render)' : 'closeout in your agent')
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
}

type UsageFor = FinishOptions['usage'] | ((run: Run) => FinishOptions['usage'])

/**
 * Why `run` has gone stale, or undefined while it hasn't: its PR closed, its
 * PR moved to a new head while nothing of the run runs, or it has waited or
 * sat idle `days` or longer. Read-only.
 */
export function staleReason(db: Db, run: Run, { open, days = DEFAULT_UNFINISHED_DAYS, now = Date.now() }: Pick<SweepOptions, 'open' | 'days' | 'now'> = {}): string | undefined {
  if (run.pr > 0 && open) {
    if (!open.has(run.pr)) return `PR #${run.pr} is closed`
    const head = open.get(run.pr)
    const running = stagesOf(db, run.key).some(({ state }) => state === 'running')
    if (head && head !== run.head && !running) return `PR #${run.pr} moved on to ${short(head)}`
  }
  const since = run.waitingFor ? run.waitingSince ?? lastActivityAt(db, run.key) : lastActivityAt(db, run.key)
  const idle = now - Date.parse(since)
  if (!(idle >= days * DAY_MS)) return undefined
  const span = `${Math.floor(idle / DAY_MS)} day${Math.floor(idle / DAY_MS) === 1 ? '' : 's'}`
  return run.waitingFor === 'confirmation' ? `its estimate waited ${span} for confirmation`
    : run.waitingFor ? `it waited ${span} for the reviewer`
    : `nothing happened to it for ${span}`
}

/**
 * Settle the repository's runs that would otherwise stay active for good, in
 * age order. For each active run (a headless launcher's claim excepted):
 *
 * - stale (staleReason): a delivered interactive review is finished, with
 *   "nothing needed the reviewer" or with what it left undone (FinishOptions
 *   `limits`); one whose final report won't render, and anything not
 *   delivered (an estimate never confirmed, a review that never reached its
 *   report, a headless draft nobody finished), is abandoned as `stale`.
 * - else, when only closeout is left: settleDelivery. A run already waiting
 *   for the same thing isn't listed again.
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
    const stale = staleReason(db, run, options)
    const outcome = stale ? settleStale(db, repo, run, stale, dryRun, usageOf(run)) : settleIdle(db, repo, run, dryRun, usageOf(run))
    if (outcome) settled.push(outcome)
  }
  return settled
}

/** A stale run settled for good: finished when it was delivered, else abandoned as stale. */
function settleStale(db: Db, repo: number, run: Run, why: string, dryRun: boolean, usage: FinishOptions['usage']): Settled | undefined {
  const delivered = run.mode === 'interactive' && run.waitingFor !== 'confirmation' && reportDone(db, run.key) &&
    stagesOf(db, run.key).find(({ stage }) => stage === 'finish')?.state !== 'done'
  const abandon = (detail: string): Settled => {
    if (!dryRun) abandonRun(db, run.key, 'stale', detail)
    return { run: dryRun ? run : getRun(db, repo, run.id) ?? run, outcome: 'abandoned', reason: detail }
  }
  if (!delivered) return abandon(why)
  // Nothing needs a person, or the run has been waited on long enough: finish it with what it left undone.
  const blocker = closeoutLeft(db, run) ? finishBlocker(db, run) : { message: '', waiting: undefined }
  const left = !blocker ? undefined : blocker.waiting ?? leftUndone(db, run)
  const reason = left ? `finished as stale (${why}); left undone: ${left}` : `finished as stale (${why}): nothing needed the reviewer`
  if (dryRun) return { run, outcome: 'finished', reason }
  try {
    const after = finishRun(db, repo, run.id, { usage, reason, limits: Boolean(left) }).run
    return { run: after, outcome: 'finished', reason }
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    return abandon(`${why}; it could not be finished: ${error.message}`)
  }
}

/** What a delivered run that isn't ready for closeout left undone: its unsettled stages, in words. */
function leftUndone(db: Db, run: Run): string {
  const open = stagesOf(db, run.key).filter(({ stage, state }) => stage !== 'finish' && (state === 'running' || state === 'pending' || state === 'failed'))
  return open.length ? open.map(({ stage, state }) => `${stage} ${state}`).join(', ') : 'closeout'
}

/** A run that isn't stale: settled on delivery when only closeout is left of it, unless it already waits for that. */
function settleIdle(db: Db, repo: number, run: Run, dryRun: boolean, usage: FinishOptions['usage']): Settled | undefined {
  if (!closeoutLeft(db, run)) return undefined
  const waiting = run.config?.post ? POST_WAIT : finishBlocker(db, run)?.waiting
  if (run.waitingFor === 'reviewer' && waiting !== undefined && run.waitingReason === waiting) return undefined
  if (dryRun) {
    if (waiting) return { run, outcome: 'waiting', reason: waiting }
    return finishBlocker(db, run) ? undefined : { run, outcome: 'finished', reason: 'nothing needed the reviewer' }
  }
  return settleDelivery(db, repo, run.id, { usage })
}

/** One line per settled run, as cleanup and run start print them. */
export function describeSettled({ run, outcome, reason }: Settled, dryRun = false): string {
  const verb = outcome === 'finished' ? (dryRun ? 'would finish' : 'finished') : outcome === 'waiting' ? (dryRun ? 'would wait for you' : 'waiting for you') : (dryRun ? 'would abandon as stale' : 'abandoned as stale')
  return `run ${run.id}: ${verb}: ${reason}`
}
