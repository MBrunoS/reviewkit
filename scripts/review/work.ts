/**
 * Coarse coordinator operations: one call to claim a stage, one to submit it.
 *
 *   reviewkit work <run> --host claude|codex [--stage <stage>]
 *     → claims a ready stage: begins it under a new attempt id and returns its
 *       spec with the evidence ledger, or says why nothing can be claimed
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
 * reason. Submitting a completed attempt again returns the same outcome.
 *
 * Output is one line of JSON. `reviewkit usage` reads `"began"` near its start
 * to split a review's tokens by stage, so it comes before the spec.
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { checkpoint, describeBudget, type BudgetStatus } from './budget'
import { describe, listEvidence, repoGit } from './evidence'
import { requireHumanConfirmation } from './report'
import { openRun } from './run-context'
import { isStage, nextStages, refusal, type Stage } from './runs'
import { completeStage, runDetails } from './stage'
import { buildSpec } from './stage-spec'
import { getRun, Refused, stageStep, stagesOf, type Db, type Run } from './state'
import type { Host } from './settings'
import { knownModel } from './verification'

/** What a claim found. `claimed` carries a spec; the others say why nothing was claimed. */
export type WorkStatus = 'claimed' | 'running' | 'ready' | 'waiting' | 'blocked' | 'decision' | 'done' | 'finished' | 'abandoned' | 'interrupted'

export interface WorkResult {
  run: string
  status: WorkStatus
  began?: Stage
  attempt?: string
  /** The command that completes this attempt. */
  submit?: string
  /** What to do, when nothing was claimed. */
  message?: string
  ready: Stage[]
  running: Stage[]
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
  /** Never claim finish: it waits for the reviewer, so only an explicit `work` begins it. */
  holdFinish?: boolean
}

const quote = (path: string) => JSON.stringify(path)

/**
 * Claim a ready stage of `run`, or say why none can be claimed. Throws
 * `Refused` when an explicitly requested stage can't begin.
 */
export function claim(db: Db, repo: number, root: string, id: string, { host, session, stage: wanted, holdFinish }: ClaimOptions): WorkResult {
  let run = getRun(db, repo, id)
  if (!run) throw new Refused(`run ${id} was removed`)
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
  // The stage boundary: a headless run applies its budget policy here, an interactive one asks.
  const budget = checkpoint(db, run)
  run = getRun(db, repo, id)!
  const next = nextStages(run.state, stagesOf(db, run.key))
  const withBudget = budget.state !== 'none' ? { budget } : {}
  if (budget.decisionRequired) {
    return { ...base, ...withBudget, status: 'decision', running: next.running, message: describeBudget(budget, run.id) }
  }
  if (next.done) return { ...base, ...withBudget, status: 'done', message: 'every stage is settled' }
  if (wanted !== undefined && !next.ready.includes(wanted)) {
    throw new Refused(refusal(run.state, stagesOf(db, run.key), 'begin', wanted) ?? `${wanted} is not ready`)
  }
  const candidates = wanted !== undefined ? [wanted] : next.ready.filter((s) => !(holdFinish && s === 'finish'))
  if (!candidates.length) {
    return {
      ...base, ...withBudget, ready: next.ready, running: next.running,
      status: next.ready.length ? 'ready' : 'running',
      message: next.ready.length ? `claim ${next.ready.join(', ')} with work --stage once the reviewer is ready` : `wait for ${next.running.join(', ')}`,
    }
  }
  const specs = candidates.map((stage) => ({ stage, spec: buildSpec(db, repo, run!, stage, host) }))
  const chosen = (specs.find(({ spec }) => spec.execution.mode === 'subagent') ?? specs[0]).stage
  if (chosen === 'finish') guardFinish(run)

  const git = repoGit(run.root)
  const ledger = listEvidence(db, repo, run, chosen, git)
  const spec = buildSpec(db, repo, run, chosen, host, { items: ledger.items.map(describe), withheld: ledger.withheld })
  const attempt = randomUUID()
  stageStep(db, run.key, 'begin', chosen, undefined, { session, attempt })
  const after = nextStages('active', stagesOf(db, run.key))
  return {
    run: run.id, began: chosen, attempt, status: 'claimed',
    submit: `${quote(spec.cli)} submit ${run.id} ${chosen} --attempt ${attempt} --host ${host}`,
    ready: after.ready, running: after.running, ...withBudget, spec,
  }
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
  const usage = 'usage: reviewkit work <run> --host claude|codex [--stage <stage>]'
  if (positionals.length !== 1) usageError(usage)
  const stage = values.stage
  if (stage !== undefined && (typeof stage !== 'string' || !isStage(stage))) usageError(`not a stage: ${stage}`)
  const host = hostOf(values.host)
  const session = sessionOf(values)
  const { db, repo, root } = openRun(positionals[0])
  try {
    print(claim(db, repo, root, positionals[0], { host, session, stage: stage as Stage | undefined }))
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
  const model = values.model
  if (model !== undefined && (typeof model !== 'string' || !knownModel(model))) usageError('--model requires a known model ID')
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
        completeStage(db, run, root, stage, { model: typeof model === 'string' ? model.trim() : undefined, session, attempt })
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
    // Headless Phase A ends at the report; the launcher validates the draft.
    if (noClaim || (run.mode === 'headless' && stage === 'report')) {
      const after = getRun(db, repo, id)!
      const next = nextStages(after.state, stagesOf(db, after.key))
      print({ run: run.id, ...done, status: after.state === 'active' ? (next.done ? 'done' : next.ready.length ? 'ready' : 'running') : after.state, ready: next.ready, running: next.running })
      return
    }
    try {
      const { run: _, ...result } = claim(db, repo, root, id, { host: host!, session, holdFinish: true })
      print({ run: run.id, ...done, ...result })
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      // The stage is done; only the follow-up claim failed.
      print({ run: run.id, ...done, status: 'blocked', message: error.message, ready: [], running: [] })
    }
  } finally {
    db.close()
  }
}
