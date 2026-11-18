/**
 * Coarse coordinator operations: one call to claim a stage, one to submit it.
 *
 *   reviewkit work <run> --host claude|codex [--stage <stage> [--adopt]]
 *     → claims a ready stage: begins it under a new attempt id and returns its
 *       spec with the evidence ledger, or says why nothing can be claimed.
 *       --adopt takes over a stage already running with no attempt the
 *       coordinator knows (begun before attempts, by `stage begin`, or by a
 *       claim whose reply was lost)
 *   reviewkit submit <run> <stage> --attempt <id> [--model <id>] (--host claude|codex | --no-claim)
 *     → validates the stage's output and completes it only if that attempt is
 *       still current, then claims the next stage as `work` would
 *
 * They replace the sequence `next`, `stage spec`, `stage begin`, `evidence
 * list` and `stage done`, `next` with the same rules: ownership (#77), stage
 * order, the budget checkpoint, the output and review checks. The host agent
 * still does the analysis and dispatches workers; the CLI owns the state.
 *
 * A failed check leaves the stage running under the same attempt, so the
 * coordinator can fix the output and submit again, or fail the stage with its
 * reason. Submitting a completed attempt again begins nothing new: it returns
 * the claim the first submission made, if that stage is still running.
 *
 * Output is one line of JSON. `reviewkit usage` reads `"began"` near its start
 * to split a review's tokens by stage, so it comes before the spec.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { checkpoint, describeBudget, type BudgetStatus } from './budget'
import { listEvidence, repoGit } from './evidence'
import { requireHumanConfirmation } from './report'
import { openRun } from './run-context'
import { isStage, nextStages, refusal, type Stage } from './runs'
import { completeStage, runDetails } from './stage'
import { buildSpec, runsInSubagent, specContext, type Ledger, type SpecContext } from './stage-spec'
import { adoptStage, getRun, Refused, stageStep, stagesOf, transaction, type Db, type Run } from './state'
import type { Host } from './settings'
import { knownModel } from './verification'

/** What a claim found. `claimed` carries a spec; the others say why nothing was claimed. */
export type WorkStatus = 'claimed' | 'running' | 'ready' | 'waiting' | 'blocked' | 'decision' | 'done' | 'finished' | 'abandoned' | 'interrupted'

export interface WorkResult {
  run: string
  status: WorkStatus
  began?: Stage
  attempt?: string
  /** A running stage taken over (`--adopt`), or a claim delivered again to a repeated submission. */
  adopted?: true
  resent?: true
  /** The command that completes this attempt. */
  submit?: string
  /** What to do, when nothing was claimed. */
  message?: string
  ready: Stage[]
  running: Stage[]
  /** Ready stages that could not be claimed, and why. */
  unavailable?: { stage: Stage; reason: string }[]
  waitingFor?: string
  disposition?: string
  dispositionDetail?: string
  dispositionAt?: string
  replacedBy?: string
  budget?: BudgetStatus
  spec?: ReturnType<typeof buildSpec>
}

export interface ClaimOptions {
  host: Host
  session?: string
  /** Claim this stage, or refuse. Without it, a ready stage that runs in a subagent comes first. */
  stage?: Stage
  /** With `stage`: take it over while it runs, under a new attempt. */
  adopt?: boolean
  /** Never claim finish: it waits for the reviewer, so only an explicit `work` begins it. */
  holdFinish?: boolean
  /** The submitted attempt this claim follows, recorded so a repeated submission gets the same claim. */
  claimedBy?: string
}

const quote = (path: string) => JSON.stringify(path)

/** Why `run` can't be claimed from at all: stopped, another coordinator's, or waiting. Undefined when it can. */
function closed(db: Db, run: Run, session: string | undefined): WorkResult | undefined {
  const details = runDetails(db, run, stagesOf(db, run.key))
  const base = { run: run.id, ready: [] as Stage[], running: [] as Stage[] }
  if (details.state !== 'active') {
    return {
      ...base, status: details.state === 'finished' ? 'finished' : details.state === 'abandoned' ? 'abandoned' : 'interrupted',
      ...(details.disposition ? { disposition: details.disposition } : {}),
      ...(details.dispositionDetail ? { dispositionDetail: details.dispositionDetail } : {}),
      ...(details.dispositionAt ? { dispositionAt: details.dispositionAt } : {}),
      ...(details.replacedBy ? { replacedBy: details.replacedBy } : {}),
      message: details.state === 'finished' ? `run ${run.id} is finished` : `run ${run.id} is ${details.state}; resume it before continuing`,
    }
  }
  if (run.coordinatorSession !== undefined && run.coordinatorSession !== session) {
    return { ...base, status: 'blocked', message: `run ${run.id} is owned by another coordinator` }
  }
  if (run.waitingFor && run.coordinatorSession) {
    return { ...base, status: 'waiting', waitingFor: run.waitingFor, message: `run ${run.id} is waiting for ${run.waitingFor}; resume it first` }
  }
  return undefined
}

/** The stage's spec with the ledger it may use, as `evidence list --json` returns it. */
function specWithLedger(db: Db, repo: number, run: Run, stage: Stage, host: Host, ctx: SpecContext, running = false) {
  const { items, withheld } = listEvidence(db, repo, run, stage, repoGit(run.root))
  const ledger: Ledger = { items, withheld }
  return buildSpec(db, repo, run, stage, host, { ledger, ctx, running })
}

/** A claim's reply. `db` is read after the begin or takeover, for the stages still ready and running. */
function claimed(db: Db, run: Run, stage: Stage, attempt: string, host: Host, spec: ReturnType<typeof buildSpec>, extra: Partial<WorkResult> = {}): WorkResult {
  const after = nextStages('active', stagesOf(db, run.key))
  return {
    run: run.id, began: stage, attempt, status: 'claimed', ...extra,
    submit: `${quote(spec.cli)} submit ${run.id} ${stage} --attempt ${attempt} --host ${host}`,
    ready: after.ready, running: after.running, spec,
  }
}

/**
 * Claim a ready stage of `run`, or say why none can be claimed. Throws
 * `Refused` when an explicitly requested stage can't begin.
 *
 * The budget checkpoint reads host logs first, outside the lock. Choosing a
 * stage, building its spec and beginning it then happen in one write
 * transaction: a concurrent claim waits, then sees this begin and picks another
 * free stage. A stage whose spec can't be built is listed as unavailable and
 * the next ready stage is tried.
 */
export function claim(db: Db, repo: number, root: string, id: string, options: ClaimOptions): WorkResult {
  const { host, session, stage: wanted, holdFinish, claimedBy, adopt } = options
  const first = getRun(db, repo, id)
  if (!first) throw new Refused(`run ${id} was removed`)
  const stop = closed(db, first, session)
  if (stop) return stop
  if (adopt) return adoptClaim(db, repo, first, wanted!, host, session)
  // The stage boundary: a headless run applies its budget policy here, an interactive one asks.
  const budget = checkpoint(db, first)
  const withBudget = budget.state !== 'none' ? { budget } : {}
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run) throw new Refused(`run ${id} was removed`)
    const stopNow = closed(db, run, session)
    if (stopNow) return stopNow
    const next = nextStages(run.state, stagesOf(db, run.key))
    const base = { run: run.id, ...withBudget, ready: next.ready, running: next.running }
    if (budget.decisionRequired) return { ...base, ready: [], status: 'decision', message: describeBudget(budget, run.id) }
    if (next.done) return { ...base, status: 'done', message: 'every stage is settled' }
    if (wanted !== undefined && !next.ready.includes(wanted)) {
      throw new Refused(refusal(run.state, stagesOf(db, run.key), 'begin', wanted) ?? `${wanted} is not ready`)
    }
    const candidates = wanted !== undefined ? [wanted] : next.ready.filter((s) => !(holdFinish && s === 'finish'))
    if (!candidates.length) {
      return {
        ...base, status: next.ready.length ? 'ready' : 'running',
        message: next.ready.length ? `claim ${next.ready.join(', ')} with work --stage once the reviewer is ready` : `wait for ${next.running.join(', ')}`,
      }
    }
    const ctx = specContext(db, run)
    const unavailable: { stage: Stage; reason: string }[] = []
    const reasonOf = (error: unknown) => {
      if (!(error instanceof Refused) || wanted !== undefined) throw error
      return error.message
    }
    // Subagent stages first, so workers start before inline work. Routing needs no full spec.
    const ordered = candidates.map((stage) => {
      try { return { stage, subagent: runsInSubagent(run, stage, ctx) } } catch (error) { return { stage, subagent: false, error: reasonOf(error) } }
    }).sort((a, b) => Number(b.subagent) - Number(a.subagent))
    for (const { stage, error } of ordered) {
      if (error !== undefined) {
        unavailable.push({ stage, reason: error })
        continue
      }
      let spec: ReturnType<typeof buildSpec>
      try {
        if (stage === 'finish') guardFinish(run)
        spec = specWithLedger(db, repo, run, stage, host, ctx)
      } catch (error) {
        unavailable.push({ stage, reason: reasonOf(error) })
        continue
      }
      const attempt = randomUUID()
      stageStep(db, run.key, 'begin', stage, undefined, { session, attempt, claimedBy })
      return { ...claimed(db, run, stage, attempt, host, spec, unavailable.length ? { unavailable } : {}), ...withBudget, spec }
    }
    return {
      ...base, status: 'blocked', unavailable,
      message: `no ready stage could be claimed: ${unavailable.map(({ stage, reason }) => `${stage}: ${reason}`).join('; ')}`,
    }
  })
}

/** Take over a running stage under a new attempt and return its claim. */
function adoptClaim(db: Db, repo: number, run: Run, stage: Stage, host: Host, session: string | undefined): WorkResult {
  return transaction(db, () => {
    const attempt = randomUUID()
    adoptStage(db, run.key, stage, session, attempt)
    const current = getRun(db, repo, run.id)!
    const spec = specWithLedger(db, repo, current, stage, host, specContext(db, current), true)
    return claimed(db, current, stage, attempt, host, spec, { adopted: true })
  })
}

/** The claim a submission of `attempt` made, delivered again while that stage still runs under it. */
function resend(db: Db, repo: number, run: Run, attempt: string, host: Host): WorkResult | undefined {
  const row = stagesOf(db, run.key).find((s) => s.claimedBy === attempt && s.state === 'running' && s.attempt !== null)
  if (!row) return undefined
  const spec = specWithLedger(db, repo, run, row.stage, host, specContext(db, run), true)
  return claimed(db, run, row.stage, row.attempt!, host, spec, { resent: true })
}

/** Finish belongs to the human reviewer: never in a headless launch, and a headless draft needs their results first. */
function guardFinish(run: Run): void {
  if (run.mode === 'headless' && process.env.REVIEWKIT_HEADLESS_RUN === run.id) {
    throw new Refused('headless Phase A stops after report; finish belongs to the human reviewer')
  }
  if (run.mode === 'headless' && run.headlessLeaseUntil === undefined) {
    try { requireHumanConfirmation(join(run.root, run.workspace)) } catch (error) { throw new Refused((error as Error).message) }
  }
}

function hostOf(value: unknown): Host {
  if (value !== 'claude' && value !== 'codex') usageError('--host is required and must be claude or codex')
  return value
}

/** The coordinator's session: --session, else REVIEWKIT_SESSION. The budget checkpoint reads it from the environment. */
function sessionOf(values: Args['values']): string | undefined {
  const session = typeof values.session === 'string' ? values.session : process.env.REVIEWKIT_SESSION
  if (session !== undefined) process.env.REVIEWKIT_SESSION = session
  return session
}

function print(result: object): void {
  console.log(JSON.stringify(result))
}

export function main({ positionals, values }: Args): void {
  const usage = 'usage: reviewkit work <run> --host claude|codex [--stage <stage> [--adopt]]'
  if (positionals.length !== 1) usageError(usage)
  const stage = values.stage
  if (stage !== undefined && (typeof stage !== 'string' || !isStage(stage))) usageError(`not a stage: ${stage}`)
  const adopt = values.adopt === true
  if (adopt && stage === undefined) usageError('--adopt needs --stage: the running stage to take over')
  const host = hostOf(values.host)
  const session = sessionOf(values)
  const { db, repo, root } = openRun(positionals[0])
  try {
    print(claim(db, repo, root, positionals[0], { host, session, stage: stage as Stage | undefined, adopt }))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit work refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}

export function submit({ positionals, values }: Args): void {
  const usage = 'usage: reviewkit submit <run> <stage> --attempt <id> [--model <id>] (--host claude|codex | --no-claim)'
  const [id, stage] = positionals
  if (positionals.length !== 2 || !isStage(stage)) usageError(usage)
  const attempt = values.attempt
  if (typeof attempt !== 'string' || !attempt.trim()) usageError('--attempt is required: the attempt id work returned with the stage')
  const model = typeof values.model === 'string' ? values.model.trim() : values.model
  if (model !== undefined && !knownModel(model)) usageError('--model requires a known model ID')
  const noClaim = values['no-claim'] === true
  if (noClaim && values.host !== undefined) usageError('--no-claim claims nothing, so it takes no --host')
  const host = noClaim ? undefined : hostOf(values.host)
  const session = sessionOf(values)
  const { db, repo, run, root } = openRun(id)
  try {
    const row = stagesOf(db, run.key).find((s) => s.stage === stage)!
    const repeated = row.state === 'done' && row.attempt === attempt
    if (!repeated) {
      try {
        completeStage(db, run, root, stage, { model: model as string | undefined, session, attempt })
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        const now = stagesOf(db, run.key).find((s) => s.stage === stage)!
        const open = now.state === 'running' && now.attempt === attempt
        console.error(`reviewkit submit refused: ${error.message}`)
        if (open) console.error(`${stage} is still running as attempt ${attempt}: fix it and submit again, or record the blocker with stage fail ${run.id} ${stage} --attempt ${attempt} --reason "<observed error>"`)
        process.exitCode = 1
        return
      }
    }
    const done = { submitted: stage, ...(repeated ? { repeated: true } : {}) }
    const status = () => {
      const after = getRun(db, repo, id)!
      const next = nextStages(after.state, stagesOf(db, after.key))
      return { status: after.state === 'active' ? (next.done ? 'done' : next.ready.length ? 'ready' : 'running') : after.state, ready: next.ready, running: next.running }
    }
    // The stage is done from here on: whatever follows, report that, never crash.
    try {
      // A repeated submission begins nothing: it returns the claim the first one made, if that stage still runs.
      if (repeated) {
        const again = noClaim ? undefined : resend(db, repo, getRun(db, repo, id)!, attempt, host!)
        const { run: _, ...result } = again ?? { run: run.id, ...status() }
        print({ run: run.id, ...done, ...result })
        return
      }
      // Headless Phase A ends at the report; the launcher validates the draft.
      if (noClaim || (run.mode === 'headless' && stage === 'report')) {
        print({ run: run.id, ...done, ...status() })
        return
      }
      const { run: _, ...result } = claim(db, repo, root, id, { host: host!, session, holdFinish: true, claimedBy: attempt })
      print({ run: run.id, ...done, ...result })
    } catch (error) {
      print({ run: run.id, ...done, ...status(), status: 'blocked', message: `${stage} is done; the next claim failed: ${(error as Error).message}` })
      if (!(error instanceof Refused)) process.exitCode = 1
    }
  } finally {
    db.close()
  }
}
