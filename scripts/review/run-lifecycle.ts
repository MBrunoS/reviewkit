/**
 * Every transition of a run and of its stages, in one place: starting a run
 * (reserve, install, activate), the headless lease, the review queue,
 * abandoning and interrupting, ownership, waits and cancel, stage steps,
 * and the PR cleanup claim that holds new runs off. Each
 * refuses with `Refused`, saying why, when the step isn't allowed (runs.ts
 * holds the stage rules).
 */
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync, readlinkSync } from 'node:fs'
import { countsAsReview, levelTraits, profileOf, reviewHistorySql } from './profiles'
import type { Scope } from './scope'
import { describeTarget, prKey } from './target'
import { AFTER, refusal, runId, type Stage, type StageAction } from './runs'
import { allRows, now, transaction, type Db } from './db'
import {
  getRun,
  launched,
  leaseExpired,
  runByKey,
  stagesOf,
  toRun,
  type AbandonDisposition,
  type Run,
  type RunConfig,
  type RunRow,
  type WaitingFor,
} from './run-records'
import { recordStageOutputs } from './stage-outputs'
import { EXECUTE_NOT_AT_DEEP } from './skip-reasons'
import type { Host } from './settings'
import { beginAttempt, endAttempts, recordSpans, type Span } from './timings'

export interface StartRun {
  coordinatorSession?: string
  waitingFor?: WaitingFor
  repo: number
  pr: number
  /** The target key when it isn't a PR; `pr` is then its number from `targetNumber`. */
  target?: string
  root: string
  base: string
  mergeBase: string
  head: string
  level: string
  incremental: boolean
  mode?: Run['mode']
  previous: string | null
  scope?: Scope | null
  config?: RunConfig
  /** Stages this run won't do, decided up front from the level and the reviewer's settings. */
  skip: Partial<Record<Stage, string>>
}

type ExistingHead = { active: Run } | { reviewed: Run } | { skipped: 'reviewed'; head: string }
export type StartResult = { started: Run } | ExistingHead

const HEADLESS_LEASE_MS = 120_000
export const HEADLESS_HEARTBEAT_MS = 20_000

/** Find completed reviews across comparison bases, including receipts left by cleanup. */
export function reviewOfHead(db: Db, repo: number, pr: number, head: string): ExistingHead | undefined {
  const row = db.prepare(
    `SELECT r.*, COALESCE(s.state = 'done', 0) AND r.headless_lease_until IS NULL AS reviewed FROM runs r
     LEFT JOIN stages s ON s.run = r.key AND s.stage = 'report'
     WHERE r.repo = ? AND r.pr = ? AND r.head = ? AND r.state IN ('active', 'finished') AND ${reviewHistorySql('r')}
       AND (r.headless_lease_until IS NULL OR r.headless_lease_until > ?)
     ORDER BY reviewed DESC, r.seq DESC LIMIT 1`,
  ).get(repo, pr, head, Date.now()) as (RunRow & { reviewed: number }) | undefined
  if (row?.reviewed) return { reviewed: toRun(row) }
  if (db.prepare('SELECT 1 FROM review_queue WHERE repo = ? AND pr = ? AND head = ? AND completed = 1').get(repo, pr, head)) {
    return { skipped: 'reviewed', head }
  }
  if (row?.state === 'active') return { active: toRun(row) }
}

export type QueuedReview = { pr: number; head: string }

/** Keep completion receipts after closed PR workspaces are cleaned up. */
function completeReview(db: Db, { repo, pr, head }: Run): void {
  db.prepare(
    'INSERT INTO review_queue (repo, pr, head, completed) VALUES (?, ?, ?, 1) ON CONFLICT (repo, pr, head) DO UPDATE SET completed = 1',
  ).run(repo, pr, head)
}

export function renewHeadlessLease(db: Db, run: number, session?: string): boolean {
  const at = Date.now()
  return db.prepare(
    "UPDATE runs SET headless_lease_until = ? WHERE key = ? AND state = 'active' AND headless_lease_until > ? AND coordinator_session IS ?",
  ).run(at + HEADLESS_LEASE_MS, run, at, session ?? null).changes === 1
}

export function publishHeadlessReview<T>(db: Db, key: number, validate: (run: Run) => T, session?: string): T {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now() || run.coordinatorSession !== session) {
      throw new Refused(`run ${run?.id ?? key} lost its headless claim`)
    }
    const output = validate(run)
    completeReview(db, run)
    db.prepare("UPDATE runs SET headless_lease_until = NULL, coordinator_session = NULL, waiting_for = 'reviewer', waiting_reason = ?, waiting_since = ? WHERE key = ?")
      .run(HEADLESS_DRAFT_WAIT, now(), key)
    return output
  })
}

export function releaseHeadlessClaim(db: Db, key: number, session: string | undefined, reason: 'failed' | 'interrupted', detail: string, invalidReport = false): void {
  transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.coordinatorSession !== session) return
    const expired = leaseExpired(run)
    interruptRun(db, key, expired ? 'interrupted' : reason, expired ? 'Headless coordinator lease expired' : detail)
    if (invalidReport) {
      db.prepare("UPDATE stages SET state = 'failed', reason = ?, ended_at = ? WHERE run = ? AND stage = 'report' AND state = 'done'")
        .run(detail, now(), key)
    }
  })
}

/**
 * Claim an interactive run for `run drive` (#161): ReviewKit's launcher holds
 * its lease and runs its agent sessions. Takes a run `run start` set up that
 * nobody works on, or one an earlier drive left interrupted (or whose lease
 * ran out). Records the host as the run's driver, which makes its sessions
 * unattended (`launched`), and skips execute at Deep, whose single session
 * can't run it (#185). Its hand-off is left pending: `driveRun` records it once the
 * report is done (`handOffDrive`, #185). An estimate waiting for confirmation is confirmed
 * only with `confirm`: the person running the command, or the TUI that
 * asked them. A run already under way in a person's own session is taken
 * only with `takeOver`.
 */
export function claimDrive(db: Db, repo: number, id: string, host: Host, session: string, { confirm = false, takeOver = false }: { confirm?: boolean; takeOver?: boolean } = {}): Run {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run) throw new Refused(`no run ${id}`)
    if (run.mode !== 'interactive') {
      throw new Refused(`run ${id} is a headless draft from an older ReviewKit: cancel it with \`reviewkit run cancel ${id}\``)
    }
    // A purpose that always runs execute (QA) has nothing to do without it, and Deep's single session can't run it (#185).
    const profile = profileOf(run)
    const deep = !levelTraits(run.level).perStageSessions
    if (!profile.followsStageSettings && profile.stages.includes('execute') && deep) {
      throw new Refused(`run ${id} is a ${profile.label ?? 'review'} run at Deep: it needs execute, which runs at Standard in v1. Start it at Standard`)
    }
    const expired = run.state === 'active' && leaseExpired(run)
    if (run.state !== 'interrupted' && run.state !== 'active') throw new Refused(`run ${id} is ${run.state}: there is nothing to drive`)
    if (run.state === 'active' && run.headlessLeaseUntil !== undefined && !expired) throw new Refused(`a launcher already drives run ${id}`)
    if (run.state === 'active' && !expired && hasRunningStage(db, run.key)) throw new Refused(`a stage of run ${id} is running outside ReviewKit's launcher; cancel the run or wait for it`)
    // A report an earlier drive completed, but whose launcher stopped before it dropped its claim,
    // is claimed again: `driveRun` then only releases and settles it. Any other is the person's to finish.
    if (!launched(run) && stagesOf(db, run.key).some((row) => row.stage === 'report' && row.state === 'done')) {
      throw new Refused(`run ${id} already has its report: finish it with \`reviewkit run finish ${id}\``)
    }
    // A run a person is reviewing in their own agent session, partway through: taking it over would
    // refuse that session's next step, so only on request (`--take-over`, e.g. after the session died).
    const started = stagesOf(db, run.key).filter((row) => row.state === 'done' || row.state === 'failed').map((row) => row.stage)
    if (run.state === 'active' && !launched(run) && started.length && !takeOver) {
      throw new Refused(`run ${id} is being reviewed in an agent session (${started.join(', ')} done): continue it there, or pass --take-over to drive it from here`)
    }
    if (run.waitingFor === 'confirmation' && !confirm) {
      throw new Refused(`run ${id} waits for its estimate to be confirmed: pass --confirm to confirm it and start`)
    }
    if (run.waitingFor === 'budget') {
      throw new Refused(`run ${id} spent its budget with optional work left: raise it with \`reviewkit budget ${id} --continue <tokens>\`, or stop optional work with \`reviewkit budget ${id} --finish\`, then run it again`)
    }
    if (prCleanupInProgress(db, repo, run.pr)) throw new Refused(`${describeTarget(run.target)} is being cleaned up; retry after cleanup`)
    const preparing = preparingRun(db, repo, run.pr, run)
    if (preparing) throw new Refused(`run ${preparing.id} is preparing a workspace for this head; retry after setup`)
    if (expired) interruptRun(db, run.key, 'interrupted', 'Launcher lease expired')
    const config: RunConfig | null = run.config ? { ...run.config, driver: host, host } : null
    if (!config) throw new Refused(`run ${id} predates pinned run settings and can't be driven; start a new review`)
    db.prepare(`UPDATE runs SET state = 'active', headless_lease_until = ?, coordinator_session = ?, config_json = ?,
      waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL,
      disposition = NULL, disposition_at = NULL, disposition_detail = NULL WHERE key = ?`)
      .run(Date.now() + HEADLESS_LEASE_MS, session, JSON.stringify(config), run.key)
    if (deep && stagesOf(db, run.key).find((row) => row.stage === 'execute')?.state === 'pending') {
      stageStep(db, run.key, 'skip', 'execute', EXECUTE_NOT_AT_DEEP, { session })
    }
    return runByKey(db, run.key)!
  })
}

/**
 * Record a driven run's hand-off as begun and done, under the launcher's own
 * claim, once its report is done (#185): no agent runs it. The report already
 * wrote the manual checks and their `checklist.md` (or there are none), and
 * the person records results in the TUI or with `reviewkit manual`. It is
 * stamped begun and done at the report's end, however late the launcher
 * records it. Changes nothing for a hand-off already done, skipped (by the plan or settings) or
 * running, or a run with none. Throws `Refused` when the claim isn't this
 * launcher's any more or the report isn't done.
 */
export function handOffDrive(db: Db, key: number, session: string): void {
  transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now() || run.coordinatorSession !== session) {
      throw new Refused(`run ${run?.id ?? key} lost its launcher's claim`)
    }
    const stages = stagesOf(db, key)
    if (!stages.some((row) => row.stage === 'report' && row.state === 'done')) throw new Refused(`run ${run.id} ended without completing the report`)
    const handoff = stages.find((row) => row.stage === 'handoff')
    if (handoff?.state !== 'pending' && handoff?.state !== 'failed') return
    // An instant right after the report, whenever the launcher gets here: a re-drive days later
    // must not move the delivery, the run's elapsed time or its last activity.
    const at = stages.find((row) => row.stage === 'report')?.endedAt ?? undefined
    stageStep(db, key, 'begin', 'handoff', undefined, { session, ...(at ? { at } : {}) })
    stageStep(db, key, 'done', 'handoff', undefined, { session, ...(at ? { at } : {}) })
  })
}

/**
 * Drop a driven run's lease once its report is done, so the delivery can be
 * settled as any interactive review's is (`settleDelivery`). Refuses when the
 * lease isn't this launcher's any more or the report isn't done.
 */
export function releaseDrive(db: Db, key: number, session: string): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now() || run.coordinatorSession !== session) {
      throw new Refused(`run ${run?.id ?? key} lost its launcher's claim`)
    }
    if (!stagesOf(db, key).some((row) => row.stage === 'report' && row.state === 'done')) throw new Refused(`run ${run.id} ended without completing the report`)
    db.prepare('UPDATE runs SET headless_lease_until = NULL, coordinator_session = NULL WHERE key = ?').run(key)
    return runByKey(db, key)!
  })
}

/**
 * Leave a driven run at its budget checkpoint for the person (#161): drop the
 * launcher's lease and mark it waiting for a budget decision, which the TUI's
 * R asks for and `reviewkit budget` records. No process waits on the answer.
 * Changes nothing, and returns undefined, when the lease isn't this
 * launcher's any more or a stage still runs: that run is interrupted instead.
 */
export function parkForBudget(db: Db, key: number, session: string): Run | undefined {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now() || run.coordinatorSession !== session) return undefined
    if (hasRunningStage(db, key)) return undefined
    db.prepare("UPDATE runs SET headless_lease_until = NULL, coordinator_session = NULL, waiting_for = 'budget', waiting_reason = ?, waiting_since = ? WHERE key = ?")
      .run(BUDGET_WAIT, now(), key)
    return runByKey(db, key)!
  })
}

/** Once the person answered the budget checkpoint (`reviewkit budget`), the run no longer waits for it: R, or `run drive`, runs it on. */
export function clearBudgetWait(db: Db, key: number): void {
  db.prepare("UPDATE runs SET waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ? AND waiting_for = 'budget'").run(key)
}

/** Claim a pinned, unpublished run after the operator confirms its previous worker stopped. */
export function resumeHeadlessRun(db: Db, repo: number, id: string, session: string): Run {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run || run.mode !== 'headless' || (run.state !== 'interrupted' && !(run.state === 'active' && leaseExpired(run)))) {
      throw new Refused(`run ${id} has no interrupted headless attempt to resume`)
    }
    if (prCleanupInProgress(db, repo, run.pr)) throw new Refused(`PR #${run.pr} is being cleaned up; retry after cleanup`)
    const preparing = preparingRun(db, repo, run.pr, run)
    if (preparing) throw new Refused(`run ${preparing.id} is preparing a workspace for this head; retry after setup`)
    if (reviewOfHead(db, repo, run.pr, run.head)) throw new Refused(`PR #${run.pr} already has an active or completed review of this head`)
    if (run.state === 'active') interruptRun(db, run.key, 'interrupted', 'Headless coordinator lease expired')
    db.prepare(`UPDATE runs SET state = 'active', headless_lease_until = ?, coordinator_session = ?,
      disposition = NULL, disposition_at = NULL, disposition_detail = NULL WHERE key = ?`)
      .run(Date.now() + HEADLESS_LEASE_MS, session, run.key)
    return runByKey(db, run.key)!
  })
}

/** Record matching open heads before launching agents. Concurrent watchers share the run lock. Only this repo's queue. */
export function enqueueReviews(db: Db, repo: number, open: QueuedReview[], selected: QueuedReview[]): QueuedReview[] {
  return transaction(db, () => {
    const openHeads = new Map(open.map(({ pr, head }) => [pr, head]))
    const selectedPrs = new Set(selected.map(({ pr }) => pr))
    const enqueue = db.prepare('INSERT OR IGNORE INTO review_queue (repo, pr, head) VALUES (?, ?, ?)')
    const remove = db.prepare('DELETE FROM review_queue WHERE repo = ? AND pr = ? AND head = ? AND completed = 0')
    for (const { pr, head } of selected) enqueue.run(repo, pr, head)
    const pending = allRows<QueuedReview>(db.prepare('SELECT pr, head FROM review_queue WHERE repo = ? AND completed = 0 ORDER BY rowid'), repo)
    return pending.filter(({ pr, head }) => {
      if (openHeads.get(pr) === head) return selectedPrs.has(pr)
      remove.run(repo, pr, head)
      return false
    })
  })
}

const SETUP_TIMEOUT_MS = 120_000

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

// A PID is meaningful only within the same kernel boot and PID namespace.
function localPidScope(): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    const namespace = readlinkSync('/proc/self/ns/pid')
    return `${boot}/${namespace}`
  } catch { return null }
}

const setupExpired = ({ createdAt }: Pick<Run, 'createdAt'>) => Date.now() - Date.parse(createdAt) >= SETUP_TIMEOUT_MS

/** Called under the write lock. A foreign installer can only be reclaimed after its deadline. */
function preparingRun(db: Db, repo: number, pr: number, scope?: { head: string; base?: string; mode?: Run['mode'] }): Run | undefined {
  const rows = allRows<RunRow>(db.prepare("SELECT * FROM runs WHERE repo = ? AND pr = ? AND state = 'preparing' ORDER BY seq"), repo, pr)
  const local = rows.length ? localPidScope() : null
  for (const row of rows) {
    if (scope && (row.head !== scope.head ||
        (row.base !== scope.base && row.mode !== 'headless' && scope.mode !== 'headless'))) continue
    const pending = toRun(row)
    const dead = local !== null && row.setup_scope === local && row.setup_pid !== null && !processAlive(row.setup_pid)
    if (!setupExpired(pending) && !dead) return pending
    abandonRun(db, row.key, 'setup failed', dead ? 'Workspace installer stopped' : 'Workspace reservation expired')
  }
}

/** Commit the run id before installing files, then activate the completed workspace. */
export function startRun(
  db: Db, start: StartRun, opts: {
    replace?: boolean
    replaceRun?: string
    install?: (run: Run) => void
    /** Run start's setup spans (timings.ts SpanBuffer), written with the activation: a start that fails leaves none. */
    spans?: () => Span[]
  } = {},
): StartResult {
  const { repo, pr } = start
  const target = start.target ?? prKey(pr)
  const reservation = transaction(db, () => {
    if (prCleanupInProgress(db, repo, pr)) throw new Refused(`${describeTarget(target)} is being cleaned up; retry run start`)
    const preparing = preparingRun(db, repo, pr, start)
    if (preparing) return { active: preparing }
    const expired = allRows<{ key: number }>(db.prepare(
      "SELECT key FROM runs WHERE repo = ? AND pr = ? AND head = ? AND state = 'active' AND headless_lease_until <= ?",
    ), repo, start.pr, start.head, Date.now())
    for (const { key } of expired) interruptRun(db, key, 'interrupted', 'Headless coordinator lease expired')
    if (start.mode === 'headless') {
      // Another launcher can complete the head while this one prepares its workspace.
      const existing = reviewOfHead(db, repo, start.pr, start.head)
      if (existing) return existing
    }
    const owner = db.prepare(
      "SELECT * FROM runs WHERE repo = ? AND pr = ? AND head = ? AND state = 'active' AND headless_lease_until IS NOT NULL ORDER BY seq DESC LIMIT 1",
    ).get(repo, start.pr, start.head) as RunRow | undefined
    if (owner) return { active: toRun(owner) }
    const active = db
      .prepare("SELECT * FROM runs WHERE repo = ? AND pr = ? AND base = ? AND head = ? AND state = 'active'")
      .get(repo, start.pr, start.base, start.head) as RunRow | undefined
    const selected = opts.replaceRun === undefined ? undefined : getRun(db, repo, opts.replaceRun)
    if (opts.replaceRun !== undefined && (!selected || selected.pr !== start.pr ||
        selected.replacedBy || (selected.state !== 'active' && selected.disposition !== 'cancelled'))) {
      throw new Refused(`run ${opts.replaceRun} is not an active or cancelled replacement target for ${describeTarget(target)}`)
    }
    if (active && (selected ? active.key !== selected.key : !opts.replace)) return { active: toRun(active) }
    const replacement = selected ?? (active && toRun(active))
    if (replacement?.state === 'active' && (replacement.headlessLeaseUntil !== undefined ||
        (replacement.coordinatorSession !== undefined && replacement.coordinatorSession !== start.coordinatorSession))) {
      return { active: replacement }
    }
    if (start.incremental && start.previous && !db.prepare('SELECT 1 FROM runs WHERE repo = ? AND id = ?').get(repo, start.previous)) {
      throw new Refused(`baseline run ${start.previous} was removed while preparing this review; retry run start`)
    }
    // An abandoned worker may still be unwinding after cleanup. Never reuse its run id.
    const { seq } = db.prepare(
      'INSERT INTO run_sequences (repo, pr, seq) VALUES (?, ?, 1) ON CONFLICT (repo, pr) DO UPDATE SET seq = seq + 1 RETURNING seq',
    ).get(repo, start.pr) as { seq: number }
    const id = runId(target, seq)
    // Reserve the run id without taking the active slot until installation succeeds.
    const createdAt = new Date(Date.now()).toISOString()
    const { key } = db.prepare(
      "INSERT INTO runs (repo, id, pr, target, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, scope_json, mode, config_json, coordinator_session, waiting_for, waiting_reason, waiting_since, setup_pid, setup_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING key",
    ).get(repo, id, start.pr, start.target ?? null, seq, start.root, start.base, start.mergeBase, start.head, start.level, start.incremental ? 1 : 0, start.previous, createdAt,
      start.scope === undefined ? null : JSON.stringify(start.scope), start.mode ?? 'interactive',
      start.config ? JSON.stringify(start.config) : null, start.coordinatorSession ?? null, start.waitingFor ?? null,
      start.waitingFor ? WAIT_REASONS[start.waitingFor] ?? null : null, start.waitingFor ? createdAt : null, process.pid, localPidScope()) as { key: number }
    for (const [stage, reason] of Object.entries(start.skip)) {
      db.prepare("INSERT INTO stages (run, stage, state, reason, ended_at) VALUES (?, ?, 'skipped', ?, ?)").run(key, stage, reason ?? null, now())
    }
    return { reserved: runByKey(db, key)!, replacement, replacementStages: replacement && stagesOf(db, replacement.key) }
  })
  if (!('reserved' in reservation)) return reservation

  const { reserved, replacement, replacementStages } = reservation
  try {
    opts.install?.(reserved)
    return transaction(db, () => {
      const pending = runByKey(db, reserved.key)
      if (pending?.disposition === 'cancelled') throw new Refused(`run ${reserved.id} was cancelled during workspace setup`)
      if (pending?.state !== 'preparing' || setupExpired(pending) || prCleanupInProgress(db, repo, pr)) {
        throw new Refused(`workspace reservation for run ${reserved.id} was lost; retry run start`)
      }
      if (replacement) {
        const current = runByKey(db, replacement.key)
        if (!current || current.state !== replacement.state || current.coordinatorSession !== replacement.coordinatorSession ||
            current.waitingFor !== replacement.waitingFor || current.replacedBy !== replacement.replacedBy ||
            !isDeepStrictEqual(stagesOf(db, current.key), replacementStages)) {
          throw new Refused(`replacement target ${replacement.id} changed during setup; check status and retry`)
        }
        if (current.state === 'active') abandonRun(db, current.key, 'replaced')
        db.prepare('UPDATE runs SET replaced_by = ? WHERE key = ?').run(reserved.id, current.key)
      }
      db.prepare("UPDATE runs SET state = 'active', setup_pid = NULL, setup_scope = NULL, headless_lease_until = ? WHERE key = ?")
        .run(start.mode === 'headless' ? Date.now() + HEADLESS_LEASE_MS : null, reserved.key)
      if (opts.spans) recordSpans(db, reserved.key, opts.spans())
      return { started: runByKey(db, reserved.key)! }
    })
  } catch (error) {
    try {
      abandonRun(db, reserved.key, 'setup failed', (error as Error).message)
    } catch (cleanupError) {
      console.warn(`reviewkit: could not record setup failure for run ${reserved.id}: ${(cleanupError as Error).message}`)
    }
    throw error
  }
}

export function abandonRun(db: Db, run: number, disposition: AbandonDisposition, detail?: string): void {
  transaction(db, () => {
    const at = now()
    const updated = db.prepare(`UPDATE runs SET state = 'abandoned', finished_at = ?, disposition = ?, disposition_at = ?,
      disposition_detail = ?, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL, setup_pid = NULL, setup_scope = NULL WHERE key = ? AND state IN ('active', 'interrupted', 'preparing')`)
      .run(at, disposition, at, detail ?? null, run)
    if (updated.changes) interruptStages(db, run, `Run ${disposition}`, at)
  })
}

/** Fail the run's running stages, saying why: their workers are gone. */
export function interruptStages(db: Db, key: number, detail: string, at = now()): void {
  db.prepare("UPDATE stages SET state = 'failed', reason = ?, ended_at = ? WHERE run = ? AND state = 'running'").run(detail, at, key)
  endAttempts(db, key, undefined, at, 'failed')
}

function interruptRun(db: Db, key: number, disposition: 'failed' | 'interrupted', detail: string): void {
  const at = now()
  interruptStages(db, key, detail, at)
  db.prepare("UPDATE runs SET state = 'interrupted', disposition = ?, disposition_at = ?, disposition_detail = ? WHERE key = ?")
    .run(disposition, at, detail, key)
}

export class Refused extends Error {}

/** What a wait the CLI starts on its own waits for, in words (#153). A reviewer wait the skill marks names no reason: it asks in the session. */
const WAIT_REASONS: Partial<Record<WaitingFor, string>> = { confirmation: 'confirm the estimate' }
/** A driven run's wait at its budget checkpoint (#161): `parkForBudget`. */
export const BUDGET_WAIT = 'the budget is spent: continue past it, or stop optional work'
/** A published headless draft's wait: a person reads it, then finishes it (`run finish`, the TUI's F), or the sweep does (#158). */
export const HEADLESS_DRAFT_WAIT = 'the headless draft is ready to finish'


/** Published headless drafts can show finish as ready after the coordinator is released. */
export function coordinatorWait(run: Run): Run['waitingFor'] {
  if (run.coordinatorSession) return run.waitingFor
}

export function assertCoordinator(run: Run, session?: string): void {
  if (run.coordinatorSession !== undefined && run.coordinatorSession !== session) throw new Refused('another coordinator owns this run')
  if (leaseExpired(run)) throw new Refused('the headless claim expired; resume the interrupted run or start a new review')
  const waiting = coordinatorWait(run)
  if (waiting) throw new Refused(`run ${run.id} is waiting for ${waiting}; nothing resumes it any more (#158): \`reviewkit run cancel ${run.id}\` cancels it`)
}

export function cancelRun(db: Db, key: number): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state === 'abandoned' && run.disposition === 'cancelled') return run
    if (!run || (run.state !== 'active' && run.state !== 'interrupted' && run.state !== 'preparing')) throw new Refused('only an active, preparing or interrupted run can be cancelled')
    abandonRun(db, key, 'cancelled')
    return runByKey(db, key)!
  })
}

function hasRunningStage(db: Db, key: number): boolean {
  return db.prepare("SELECT 1 FROM stages WHERE run = ? AND state = 'running' LIMIT 1").get(key) !== undefined
}

/**
 * Let `run finish` close a run out from the command line: no owner, no
 * reviewer wait, so the finish steps that follow run unowned. Only inside the
 * transaction that finishes the run, after its checks: finishing clears both
 * anyway, and a refusal rolls this back with the rest.
 */
export function releaseForCloseout(db: Db, key: number): void {
  db.prepare('UPDATE runs SET coordinator_session = NULL, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ?').run(key)
}

/**
 * Mark a delivered run waiting for the reviewer, with what it waits for
 * (#153): its closeout needs a person. Changes nothing, and returns
 * undefined, unless the run is still active, interactive and unleased, with
 * no running stage. Keeps the time an earlier reviewer wait began.
 */
export function markDeliveredWaiting(db: Db, key: number, reason: string): Run | undefined {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.mode !== 'interactive' || run.headlessLeaseUntil !== undefined || hasRunningStage(db, key)) return undefined
    if (run.waitingFor === 'confirmation') return undefined
    db.prepare("UPDATE runs SET waiting_for = 'reviewer', waiting_reason = ?, waiting_since = COALESCE(CASE WHEN waiting_for = 'reviewer' THEN waiting_since END, ?) WHERE key = ?")
      .run(reason, now(), key)
    return runByKey(db, key)!
  })
}

export interface StepOptions {
  beforeDone?: (run: Run) => void
  model?: string
  /** For done: why a stage its spec routed to a subagent ran inline. Any other step clears it. */
  inlineReason?: string
  session?: string
  /** For begin, the attempt id to bind (else a fresh one). For done and fail, the attempt that must be current. */
  attempt?: string
  /** For begin, the attempt whose submission claimed this stage, so a repeated submission returns the same claim. */
  claimedBy?: string
  /** For begin: done and fail must then name the attempt. Set by `work`, whose callers always hold it. */
  bound?: boolean
  /**
   * When the step happened, if not now: a driven run's hand-off is stamped at its report's end (`handOffDrive`, #185),
   * so a late re-drive doesn't move the delivery. Never later than now.
   */
  at?: string
}

/**
 * Why a step isn't allowed, in the order the caller should hear it: the run
 * and its owner, the stage's state, then the attempt. Read-only: callers run
 * it before slower checks, and stageStep runs it again under the write lock.
 */
export function checkStep(db: Db, key: number, action: StageAction, stage: Stage, { session, attempt }: Pick<StepOptions, 'session' | 'attempt'> = {}): { run: Run; stages: ReturnType<typeof stagesOf> } {
  const run = runByKey(db, key)
  if (!run) throw new Refused("the run was removed while this step ran. `reviewkit status <pr>` lists a PR's runs")
  if (run.state === 'active') {
    assertCoordinator(run, session)
    if (run.headlessLeaseUntil !== undefined && stage === 'finish') throw new Refused('wait for the headless launcher to validate Phase A')
  }
  if (run.state === 'abandoned' && run.disposition) throw new Refused(`this run was ${run.disposition}`)
  const stages = stagesOf(db, key)
  const why = refusal(run.state, stages, action, stage)
  if (why) throw new Refused(why)
  const current = stages.find((s) => s.stage === stage)
  if (!current) throw new Refused(`${stage} is not configured for this run`)
  if (attempt === undefined && (action === 'done' || action === 'fail') && current.attemptBound) {
    throw new Refused(`${stage} was claimed with work as attempt ${current.attempt}; pass --attempt to ${action === 'done' ? 'submit' : 'fail'} it, so a stale worker can't settle a later attempt`)
  }
  if (attempt !== undefined && (action === 'done' || action === 'fail') && current.attempt !== attempt) {
    throw new Refused(current.attempt === null
      ? `${stage} is running without a recorded attempt (begun before attempts were recorded): cancel the run with \`reviewkit run cancel ${run.id}\``
      : `attempt ${attempt} is no longer ${stage}'s current attempt (${current.attempt}): another claim took the stage over. Stop this work and leave the stage's output to the current attempt`)
  }
  return { run, stages }
}

/**
 * Apply one stage step. Throws `Refused` with the reason when the step isn't
 * allowed (see runs.ts). Finishing the `finish` stage finishes the run.
 *
 * `begin` binds an attempt id to the stage (the caller's, or a fresh one).
 * `done` and `fail` given an `attempt` refuse unless it is the running stage's
 * current attempt, so a stale worker or an earlier claim can't settle a later one.
 */
export function stageStep(
  db: Db, key: number, action: StageAction, stage: Stage, reason?: string,
  { beforeDone, model, session, attempt, claimedBy, bound, inlineReason, at: stamp }: StepOptions = {},
): Run {
  return transaction(db, () => {
    const { run, stages } = checkStep(db, key, action, stage, { session, attempt })
    if (action === 'skip' && stages.find((s) => s.stage === stage)!.state === 'skipped') return run // keeps its first reason
    if (action === 'done') beforeDone?.(run)
    const state = AFTER[action]
    const current = now()
    const at = stamp !== undefined && stamp < current ? stamp : current
    const begin = action === 'begin'
    const attemptId = begin ? attempt ?? randomUUID() : null
    db.prepare(
      `INSERT INTO stages (run, stage, state, reason, started_at, ended_at, model, attempt, claimed_by, attempt_bound, inline_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run, stage) DO UPDATE SET state = excluded.state, reason = excluded.reason,
         started_at = COALESCE(excluded.started_at, started_at), ended_at = excluded.ended_at, model = excluded.model,
         inline_reason = excluded.inline_reason,
         attempt = CASE WHEN ? THEN excluded.attempt ELSE attempt END,
         claimed_by = CASE WHEN ? THEN excluded.claimed_by ELSE claimed_by END,
         attempt_bound = CASE WHEN ? THEN excluded.attempt_bound ELSE attempt_bound END`,
    ).run(key, stage, state, reason ?? (action === 'fail' ? 'Stage failed' : null), begin ? at : null, begin ? null : at,
      action === 'done' ? model ?? null : null, attemptId, begin ? claimedBy ?? null : null, begin && bound ? 1 : 0,
      action === 'done' ? inlineReason ?? null : null, begin ? 1 : 0, begin ? 1 : 0, begin ? 1 : 0)
    // Each attempt keeps its own span (timings.ts), so a retry doesn't lose the failed attempt's time (#152).
    if (begin) beginAttempt(db, key, stage, attemptId!, at)
    else endAttempts(db, key, stage, at, state)
    // What plan and audit produced, while their outputs are still in the workspace. Never refuses the step.
    if (action === 'done') recordStageOutputs(db, run, stage)
    if (action === 'done' && stage === 'finish') {
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ?, coordinator_session = NULL, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ?").run(at, key)
    }
    // Only code-review history leaves a receipt of a reviewed head: a QA run's report is no code review of its head.
    if (action === 'done' && stage === 'report' && run.mode === 'interactive' && countsAsReview(run)) completeReview(db, run)
    return runByKey(db, key)!
  })
}

/** Called under the write lock so cleanup and a new run cannot claim the PR together. */
function prCleanupInProgress(db: Db, repo: number, pr: number): boolean {
  const claim = db.prepare('SELECT pid FROM pr_cleanup WHERE repo = ? AND pr = ?').get(repo, pr) as { pid: number } | undefined
  if (!claim) return false
  try {
    process.kill(claim.pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    releasePrCleanup(db, repo, pr, claim.pid)
    return false
  }
}

export function claimPrCleanup(db: Db, repo: number, pr: number, protectActive: boolean): boolean {
  return transaction(db, () => {
    if (prCleanupInProgress(db, repo, pr) || preparingRun(db, repo, pr)) return false
    if (protectActive && db.prepare("SELECT 1 FROM runs WHERE repo = ? AND pr = ? AND state = 'active'").get(repo, pr)) return false
    db.prepare('INSERT INTO pr_cleanup (repo, pr, pid) VALUES (?, ?, ?)').run(repo, pr, process.pid)
    return true
  })
}

export function releasePrCleanup(db: Db, repo: number, pr: number, pid = process.pid): void {
  db.prepare('DELETE FROM pr_cleanup WHERE repo = ? AND pr = ? AND pid = ?').run(repo, pr, pid)
}
