/**
 * Coarse coordinator operations: one call to claim a stage, one to submit it.
 *
 *   reviewkit work <run> --host claude|codex [--stage <stage> [--adopt]]
 *     → claims a stage: begins it under a new attempt id and returns its spec
 *       with the evidence ledger, or says why nothing was claimed.
 *       Without --stage it claims only pending stages other than finish.
 *       Finish (which waits for the reviewer) and failed stages (which wait
 *       for their blocker) are claimed only by name. --adopt takes over a
 *       stage already running with no attempt the coordinator knows
 *   reviewkit submit <run> <stage> --attempt <id> [--model <id>] [--inline-reason <why>] (--host claude|codex | --no-claim)
 *     → validates the stage's output and completes it only if that attempt is
 *       still current, then claims the next stage as a plain `work` would.
 *       --inline-reason records why a stage its spec routed to a subagent ran
 *       inline: status and the report's header show it
 *
 * They replace the sequence `next`, `stage spec`, `stage begin`, `evidence
 * list` and `stage done`, `next` with the same rules: ownership (#77), stage
 * order, the budget checkpoint, the finish guard, the output and review
 * checks. The host agent still does the analysis and dispatches workers; the
 * CLI owns the state.
 *
 * A failed check leaves the stage running under the same attempt, so the
 * coordinator can fix the output and submit again, or fail the stage with its
 * reason. Submitting a completed attempt again begins nothing new: it returns
 * the claim the first submission made, if that stage is still running.
 *
 * Once a submission of report or hand-off leaves only closeout (#153), the
 * delivery is settled (settle.ts) instead of claiming: a run that needs
 * nobody finishes (`status: finished`, `finishedOnDelivery`), and one that
 * does waits for the reviewer (`status: waiting`, with `waitingReason`).
 *
 * Output is one line of JSON. `reviewkit usage` reads `"began"` near its start
 * to split a review's tokens by stage, so it comes before the spec.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { hasStructuredReview } from './check-review'
import { needsDeep, renderReport } from './report'
import { copiedTextProblem } from './check-report'
import { hostArg, sessionArg, usageError, type Args } from './args'
import { checkpoint, describeBudget, type BudgetStatus, type Measure } from './budget'
import { evidenceOf, listEvidence, repoGit } from './evidence'
import { openRun } from './run-context'
import { kindOf, prOf } from './target'
import { isStage, nextStages, pinnedStages, refusal, type Stage, type StageRow } from './runs'
import { completeStage, guardFinish, guardPinned, runDetails } from './stage'
import { buildSpec, NEEDS_DEEP_FILES, executeOnDemand, explainBeforePlan, nearbyNotNeeded, runsInSubagent, secondExplainBlocker, specContext, type SpecContext } from './stage-spec'
import { transaction, type Db } from './db'
import { getRun, stagesOf, type Run } from './run-records'
import { adoptStage, assertCoordinator, coordinatorWait, checkAdopt, checkStep, Refused, stageStep } from './run-lifecycle'
import type { Host } from './settings'
import { knownModel } from './verification'
import { revertLaunchFor } from './revert-job'
import { toolRoot } from './tool-root'
import { settleDelivery, type Settled } from './settle'
import { timed } from './timings'

/**
 * Why a reply claimed nothing, or `claimed`:
 * - `available`: a plain `work` would claim a stage (a submission with --no-claim, or repeated).
 * - `running`: wait for the running stages. `held` may list stages that need claiming by name.
 * - `held`: nothing runs; every ready stage needs claiming by name: finish, or a failed stage.
 * - `blocked`: another coordinator owns the run, or no ready stage could be built (`unavailable`).
 * - `preparing`: `run start` is still setting the run up; nothing is wrong yet.
 */
export type WorkStatus = 'claimed' | 'available' | 'running' | 'held' | 'waiting' | 'blocked' | 'decision' | 'done' | 'preparing' | 'finished' | 'abandoned' | 'interrupted' | 'unknown'

/** A ready stage that a plain claim leaves alone, and why. */
export interface Held { stage: Stage; reason: string }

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
  held?: Held[]
  /** Ready stages that could not be claimed, and why. */
  unavailable?: { stage: Stage; reason: string }[]
  waitingFor?: string
  /** What the run waits for, in words, when the CLI recorded it ("hand-off pending"). */
  waitingReason?: string
  /** The submission finished the run: delivered, and nothing needed the reviewer (#153). */
  finishedOnDelivery?: true
  disposition?: string
  dispositionDetail?: string
  dispositionAt?: string
  replacedBy?: string
  budget?: BudgetStatus
  spec?: ReturnType<typeof buildSpec>
  /**
   * Start the run's revert check now, in the background, with this command (revert-job.ts).
   * Present only when it should start: the audit is still to come and no check ran or runs.
   */
  revertCheck?: { command: string }
}

export interface ClaimOptions {
  host: Host
  session?: string
  /** Claim this stage by name, including finish or a failed stage, or refuse. */
  stage?: Stage
  /** With `stage`: take it over while it runs, under a new attempt. */
  adopt?: boolean
  /** The submitted attempt this claim follows, recorded so a repeated submission gets the same claim. */
  claimedBy?: string
  /** How the budget checkpoint measures usage. Tests replace it; the CLI reads the host logs. */
  measure?: Measure
}

const quote = (path: string) => JSON.stringify(path)

/**
 * Where a run stands for claiming, from its stages. Pure. `claimable` are the
 * pending stages a plain claim takes; finish and failed stages are `held`.
 */
export function standing(run: Pick<Run, 'state'>, stages: StageRow[]): { status: WorkStatus; ready: Stage[]; running: Stage[]; claimable: Stage[]; held: Held[] } {
  const next = nextStages(run.state, stages)
  const row = (stage: Stage) => stages.find((s) => s.stage === stage)!
  const held: Held[] = next.ready.flatMap((stage): Held[] =>
    stage === 'finish' ? [{ stage, reason: 'finish waits for the reviewer: claim it by name when closeout can begin' }]
      : row(stage).state === 'failed' ? [{ stage, reason: `failed: ${row(stage).reason ?? 'no reason recorded'}. Claim it by name once the blocker is resolved` }]
      : [])
  const claimable = next.ready.filter((stage) => !held.some((h) => h.stage === stage))
  const status: WorkStatus = run.state !== 'active' ? run.state
    : next.done ? 'done' : claimable.length ? 'available' : next.running.length ? 'running' : held.length ? 'held' : 'done'
  return { status, ready: next.ready, running: next.running, claimable, held }
}

/**
 * The order a plain claim offers ready stages in, lowest first: subagent
 * stages, then an inline explain that goes before plan, then the rest in
 * review order (the sort is stable).
 */
function claimRank(run: Run, stage: Stage, host: Host, ctx: SpecContext): number {
  if (runsInSubagent(run, stage, host, ctx)) return 0
  return stage === 'explain' && explainBeforePlan(ctx) ? 1 : 2
}

/** What a person usually asks for after a finished review, and what the agent runs for it. */
export function afterFinish(target: string): string {
  const pr = prOf(target)
  if (pr !== undefined) return `Next: after new commits are pushed, \`run start ${pr}\` reviews only those and rechecks this review's open findings; --full reviews the whole PR again.`
  if (kindOf(target) === 'uncommitted') return 'Next: after more edits, `run start --uncommitted` reviews the working tree as it is then.'
  return 'Next: after more commits, start a review of the new commits or range.'
}

/** Why `run` can't be claimed from at all: stopped, another coordinator's, or waiting. Undefined when it can. */
function closed(db: Db, run: Run, session: string | undefined): WorkResult | undefined {
  const details = runDetails(db, run, stagesOf(db, run.key))
  const base = { run: run.id, ready: [] as Stage[], running: [] as Stage[] }
  if (details.state === 'preparing') {
    return { ...base, status: 'preparing', message: `run ${run.id} is still being set up by run start; work on it once run start has printed it` }
  }
  if (details.state !== 'active') {
    return {
      ...base, status: details.state,
      ...(details.disposition ? { disposition: details.disposition } : {}),
      ...(details.dispositionDetail ? { dispositionDetail: details.dispositionDetail } : {}),
      ...(details.dispositionAt ? { dispositionAt: details.dispositionAt } : {}),
      ...(details.replacedBy ? { replacedBy: details.replacedBy } : {}),
      message: details.state === 'finished' ? `run ${run.id} is finished. ${afterFinish(run.target)}` : `run ${run.id} is ${details.state}; resume it before continuing`,
    }
  }
  // The same ownership and waiting rules as every lifecycle step.
  try {
    assertCoordinator(run, session)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    const waitingFor = coordinatorWait(run)
    return waitingFor && (run.coordinatorSession === undefined || run.coordinatorSession === session)
      ? { ...base, status: 'waiting', waitingFor, ...(run.waitingReason ? { waitingReason: run.waitingReason } : {}), message: run.waitingReason ? `${error.message} (waiting for: ${run.waitingReason})` : error.message }
      : { ...base, status: 'blocked', message: error.message }
  }
  return undefined
}

/**
 * A stage's spec with the ledger it may use, as `evidence list --json`
 * returns it. Reads files and runs git, so callers build it before taking the
 * write lock. Throws `Refused` when the stage's spec can't be built.
 */
function prepare(db: Db, repo: number, run: Run, stage: Stage, host: Host, running = false, ctx = specContext(db, run)) {
  if (stage === 'second-explain') return buildSpec(db, repo, run, stage, host, { ctx, running })
  const ledger = listEvidence(db, repo, run, stage, repoGit(run.root))
  return buildSpec(db, repo, run, stage, host, { ledger: { items: ledger.items, withheld: ledger.withheld }, ctx, running })
}

/** A claim's reply. `db` is read after the begin or takeover, for the stages still ready and running. */
function claimed(db: Db, run: Run, stage: Stage, attempt: string, host: Host, spec: ReturnType<typeof buildSpec>, extra: Partial<WorkResult> = {}): WorkResult {
  const current = getRun(db, run.repo, run.id) ?? run
  const { ready, running, held } = standing(current, stagesOf(db, run.key))
  return {
    run: run.id, began: stage, attempt, status: 'claimed', ...extra,
    submit: `${quote(spec.cli)} submit ${run.id} ${stage} --attempt ${attempt} --host ${host}`,
    ready, running, ...(held.length ? { held } : {}), spec,
  }
}

/** The budget checkpoint, which reads host logs: run it before the write lock. */
function budgetOf(db: Db, run: Run, measure?: Measure): { budget: BudgetStatus; withBudget: { budget?: BudgetStatus } } {
  const budget = checkpoint(db, run, measure)
  return { budget, withBudget: budget.state !== 'none' ? { budget } : {} }
}

/**
 * Claim a stage of `run`, or say why none was claimed. Throws `Refused` when
 * a stage requested by name can't begin.
 *
 * Specs and ledgers read files and run git, so each is built before the write
 * lock. The lock covers only the begin, which checks again that the stage can
 * still begin: a concurrent claim that took it first sends this one on to the
 * next stage. A stage that can't be built or begun is listed as unavailable.
 */
export function claim(db: Db, repo: number, _root: string, id: string, options: ClaimOptions): WorkResult {
  const { host, session, stage: wanted, claimedBy, adopt, measure } = options
  const first = getRun(db, repo, id)
  if (!first) throw new Refused(`run ${id} was removed`)
  const stop = closed(db, first, session)
  if (stop) return stop
  // The stage boundary: a headless run applies its budget policy here, an interactive one asks.
  const { budget, withBudget } = budgetOf(db, first, measure)
  if (budget.decisionRequired) {
    const { running } = standing(first, stagesOf(db, first.key))
    return { run: first.id, ...withBudget, status: 'decision', ready: [], running, message: describeBudget(budget, first.id) }
  }
  if (adopt) return { ...adoptClaim(db, repo, first, wanted!, host, session), ...withBudget }

  const unavailable: { stage: Stage; reason: string }[] = []
  // Stages another claim began first: not broken, just taken.
  const taken = new Set<Stage>()
  const skip = (stage: Stage, error: unknown) => {
    if (!(error instanceof Refused) || wanted !== undefined) throw error
    if (!unavailable.some((u) => u.stage === stage)) unavailable.push({ stage, reason: error.message })
  }
  for (;;) {
    const next = selectStage(db, repo, id, { host, session, wanted, taken, unavailable, skip })
    if ('result' in next) return { ...next.result, ...withBudget }
    const { run, stage, ctx } = next
    let spec: ReturnType<typeof buildSpec>
    try {
      if (stage === 'finish') guardFinish(run, 'begin')
      spec = prepare(db, repo, run, stage, host, false, ctx)
    } catch (error) {
      skip(stage, error)
      continue
    }
    const attempt = randomUUID()
    try {
      // The lock covers only the begin, which checks ownership and readiness again.
      transaction(db, () => stageStep(db, run.key, 'begin', stage, undefined, { session, attempt, claimedBy, bound: true }))
    } catch (error) {
      if (wanted === undefined && error instanceof Refused && stagesOf(db, run.key).find((s) => s.stage === stage)!.state === 'running') taken.add(stage)
      else skip(stage, error)
      continue
    }
    return { ...claimed(db, run, stage, attempt, host, spec, unavailable.length ? { unavailable } : {}), ...withBudget }
  }
}

interface Selection {
  host: Host
  session?: string
  wanted?: Stage
  /** Stages another claim began first. */
  taken?: Set<Stage>
  /** Stages that could not be claimed, and why: skipped, and reported when nothing else is left. */
  unavailable?: { stage: Stage; reason: string }[]
  /** Called with a stage whose routing failed; rethrows what it doesn't handle. */
  skip?: (stage: Stage, error: unknown) => void
}

/**
 * The stage a claim takes next, or the reply when it takes none. Applies
 * the on-demand skips on the way (Standard's execute, nearby with no leads), as a plain claim does.
 * Throws `Refused` when a stage asked for by name isn't ready.
 */
function selectStage(db: Db, repo: number, id: string, { host, session, wanted, taken = new Set(), unavailable = [], skip = (_s, error) => { throw error } }: Selection):
  { run: Run; stage: Stage; ctx: SpecContext } | { result: WorkResult } {
  for (;;) {
    const run = getRun(db, repo, id)
    if (!run) throw new Refused(`run ${id} was removed`)
    const stopNow = closed(db, run, session)
    if (stopNow) return { result: stopNow }
    const where = standing(run, stagesOf(db, run.key))
    const base = { run: run.id, ready: where.ready, running: where.running, ...(where.held.length ? { held: where.held } : {}) }
    if (wanted !== undefined && !where.ready.includes(wanted)) {
      throw new Refused(refusal(run.state, stagesOf(db, run.key), 'begin', wanted) ?? `${wanted} is not ready`)
    }
    const candidates = (wanted !== undefined ? [wanted] : where.claimable).filter((stage) => !taken.has(stage) && !unavailable.some((u) => u.stage === stage))
    if (!candidates.length) {
      if (unavailable.length) {
        return { result: { ...base, unavailable, status: 'blocked', message: `no ready stage could be claimed: ${unavailable.map(({ stage, reason }) => `${stage}: ${reason}`).join('; ')}` } }
      }
      const status = where.status === 'available' ? 'running' : where.status
      return {
        result: {
          ...base, status,
          message: status === 'running' ? `wait for ${where.running.join(', ')}` : status === 'held' ? 'every ready stage needs claiming by name: see held' : 'every stage is settled',
        },
      }
    }
    // Subagent stages first, so workers start before inline work, then an inline explain
    // before plan, so its paraphrase is written before the session reads intent.md (#86).
    // Routing needs no full spec.
    const ctx = specContext(db, run)
    const ordered = candidates.map((stage) => {
      try { return { stage, rank: claimRank(run, stage, host, ctx) } } catch (error) { skip(stage, error); return undefined }
    }).filter((c) => c !== undefined).sort((a, b) => a.rank - b.rank)
    if (!ordered.length) continue
    const { stage } = ordered[0]
    // Standard's execute runs on demand: skipped, with its reason, when the audit left nothing for it.
    // Nearby is skipped the same way when the CLI found no lead for it, rather than spending an agent turn on one line.
    const notNeeded = wanted === undefined
      ? stage === 'second-explain' ? secondExplainBlocker(run, host, ctx.stages) : executeOnDemand(run, stage) ?? nearbyNotNeeded(run, stage, ctx.stages)
      : null
    if (notNeeded) {
      try { stageStep(db, run.key, 'skip', stage, notNeeded, { session }) } catch (error) { skip(stage, error) }
      continue
    }
    return { run, stage, ctx }
  }
}

/**
 * The stage a plain `work` would claim next, without beginning it, or the
 * reply when there is none. The on-demand skips are applied, so the
 * stage returned is one that will run. The headless launcher names each
 * session's stage with it, in the same order `claim` uses.
 */
export function nextClaim(db: Db, repo: number, id: string, host: Host, session: string | undefined): { stage: Stage } | { result: WorkResult } {
  const unavailable: { stage: Stage; reason: string }[] = []
  const skip = (stage: Stage, error: unknown) => {
    if (!(error instanceof Refused)) throw error
    unavailable.push({ stage, reason: error.message })
  }
  const next = selectStage(db, repo, id, { host, session, unavailable, skip })
  return 'result' in next ? next : { stage: next.stage }
}

/**
 * Take over a running stage under a new attempt and return its claim. The
 * guards of beginning it apply: the finish guard here, ownership and the
 * headless lease in adoptStage, the budget checkpoint in claim().
 */
function adoptClaim(db: Db, repo: number, run: Run, stage: Stage, host: Host, session: string | undefined): WorkResult {
  checkAdopt(db, run.key, stage, session)
  if (stage === 'finish') guardFinish(run, 'begin')
  const spec = prepare(db, repo, run, stage, host, true)
  const attempt = randomUUID()
  adoptStage(db, run.key, stage, session, attempt)
  return claimed(db, run, stage, attempt, host, spec, { adopted: true })
}

/**
 * The claim a submission of `attempt` made, delivered again while that stage
 * still runs under it, for the run's current coordinator only. Undefined when
 * there is none: the caller reports where the run stands.
 */
function resend(db: Db, repo: number, run: Run, attempt: string, host: Host, session: string | undefined): WorkResult | undefined {
  const stop = closed(db, run, session)
  if (stop) return stop
  const row = stagesOf(db, run.key).find((s) => s.claimedBy === attempt && s.state === 'running' && s.attempt !== null)
  if (!row) return undefined
  const spec = prepare(db, repo, run, row.stage, host, true)
  return claimed(db, run, row.stage, row.attempt!, host, spec, { resent: true })
}

/**
 * The report stage's submission renders the draft itself, so the stage needs
 * no separate `report` and `check-review` calls (#91); `completeStage` then
 * runs check-review on what it rendered. Returns why the stage can't be done
 * yet, or undefined:
 * - the render's problems, all of them, in one reply;
 * - unproven claims the verifier must see first: the verification input, as
 *   `report --verification-input` prints it, so that needs no call of its own.
 *   It asks once: after `verification-input.json` is written (the protocol's
 *   step 2), a host that can't run the verifier continues without it.
 * Ownership and the attempt are checked first: a stale worker must not
 * overwrite the live attempt's report. A run without report-prose.json (an
 * older Markdown report) is left to completeStage.
 */
function renderForSubmit(db: Db, repo: number, run: Run, host: Host, session: string | undefined, attempt: string): string | undefined {
  checkStep(db, run.key, 'done', 'report', { session, attempt })
  if (!hasStructuredReview(db, run)) return undefined
  try {
    renderReport(db, repo, run.id)
  } catch (error) {
    const copied = copiedProblems(db, run)
    return `the report did not render; fix report-prose.json or the findings and submit again:\n${(error as Error).message}${copied.length
      ? `\nThe report copies these as written, so they can cause it: ${copied.join('; ')}. Edit a Needs Deep line in its file. An unchecked item can't be edited: resolve it only if you did the work, otherwise fail the report and name the item`
      : ''}`
  }
  const ws = join(run.root, run.workspace)
  if (['verification.json', 'verification-input.json'].some((file) => existsSync(join(ws, file)))) return undefined
  const batch = JSON.parse(renderReport(db, repo, run.id, { verificationInput: host })) as { model: string | null; candidates: unknown[]; scope?: 'all' }
  if (!batch.model || !batch.candidates.length) return undefined
  const subject = batch.scope === 'all' ? 'finding(s)' : 'unproven claim(s)'
  return `${batch.candidates.length} ${subject} need the independent verifier before the report is done. Follow the report skill's verification steps with this verification input, then submit again:\n${JSON.stringify(batch)}`
}

/**
 * The text the renderer copies from earlier stages that the report check
 * would refuse: open unchecked items and `## Needs Deep` lines, named by where
 * they are, since report-prose.json and the findings don't hold them.
 */
function copiedProblems(db: Db, run: Run): string[] {
  const ws = join(run.root, run.workspace)
  const unchecked = evidenceOf(db, run.key).flatMap(({ evidenceId, stage, record }) => {
    const problem = record.kind === 'unchecked' && !record.resolved ? copiedTextProblem(record.what) : undefined
    return problem ? [`unchecked ${evidenceId} (${stage}) ${problem}`] : []
  })
  const deep = Object.values(NEEDS_DEEP_FILES).flatMap((file) => !existsSync(join(ws, file)) ? []
    : needsDeep(readFileSync(join(ws, file), 'utf8')).flatMap((line) => {
      const problem = copiedTextProblem(line)
      return problem ? [`${file}'s "## Needs Deep" line "${line}" ${problem}`] : []
    }))
  return [...unchecked, ...deep]
}

/** The first of a stage session's stages still to run: what its `work`, and a `submit` before it, claim. */
function pinnedNext(db: Db, run: Run, pinned: Stage[]): Stage | undefined {
  const rows = stagesOf(db, run.key)
  return pinned.find((stage) => !['done', 'skipped'].includes(rows.find((row) => row.stage === stage)?.state ?? ''))
}

/** The coordinator's session. The budget checkpoint reads it from the environment. */
function sessionOf(values: Args['values']): string | undefined {
  const session = sessionArg(values)
  if (session !== undefined) process.env.REVIEWKIT_SESSION = session
  return session
}

/** Stages a spec can route to a subagent: only they can have run inline against it. */
export const SUBAGENT_STAGES: readonly Stage[] = ['explain', 'nearby']

/**
 * `--inline-reason`: why a stage its spec said `subagent` for ran inline (the
 * host couldn't spawn an agent or set its model). Stored on the stage (#86).
 */
export function inlineReasonArg(value: unknown, stage: Stage): string | undefined {
  if (value === undefined) return undefined
  const reason = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!reason) usageError('--inline-reason needs the reason: why the stage ran inline instead of in a subagent')
  if (!SUBAGENT_STAGES.includes(stage)) usageError(`--inline-reason is only for ${SUBAGENT_STAGES.join(' and ')}: no other stage runs in a subagent`)
  return reason
}

/** A submission's reply once its delivery was settled: finished, or waiting for the reviewer with what for. */
export function delivery({ run, outcome, reason }: Settled, host?: Host): Omit<WorkResult, 'run'> {
  if (outcome === 'finished') {
    return {
      status: 'finished', finishedOnDelivery: true, ready: [], running: [],
      message: `run ${run.id} is delivered and needed nothing more from the reviewer, so it is finished: final report, usage and finding statuses recorded. ${afterFinish(run.target)}`,
    }
  }
  return {
    status: 'waiting', waitingFor: 'reviewer', waitingReason: reason, ready: [], running: [],
    message: `run ${run.id}'s report is delivered; closeout waits for the reviewer: ${reason}. When they answer, run \`run resume ${run.id}\`, then claim finish with \`work ${run.id} --host ${host ?? '<host>'} --stage finish\``,
  }
}

function print(result: object): void {
  console.log(JSON.stringify(result))
}

/** Replies a coordinator acts on while the run goes on: the ones that may start the revert check. */
const LAUNCHING: readonly WorkStatus[] = ['claimed', 'available', 'running', 'held']

/**
 * `result` with the revert check to start, when one should start now. Reads the
 * workspace, never throws: a reply is never lost to the check's bookkeeping.
 */
export function withRevertCheck<T extends Pick<WorkResult, 'status'>>(db: Db, repo: number, id: string, result: T): T & Pick<WorkResult, 'revertCheck'> {
  if (!LAUNCHING.includes(result.status)) return result
  try {
    const run = getRun(db, repo, id)
    if (!run) return result
    const ctx = specContext(db, run)
    const launch = revertLaunchFor(run, ctx.stages, { settingOn: ctx.settings.stages.revertCheck, trivialCandidate: ctx.trivialCandidate, meta: ctx.meta }, join(toolRoot(), 'bin', 'reviewkit'))
    return launch.start ? { ...result, revertCheck: { command: launch.command } } : result
  } catch {
    return result
  }
}

export function main({ positionals, values }: Args): void {
  const usage = 'usage: reviewkit work <run> --host claude|codex [--stage <stage> [--adopt]]'
  if (positionals.length !== 1) usageError(usage)
  const stage = values.stage
  if (stage !== undefined && (typeof stage !== 'string' || !isStage(stage))) usageError(`not a stage: ${stage}`)
  const adopt = values.adopt === true
  if (adopt && stage === undefined) usageError('--adopt needs --stage: the running stage to take over')
  const host = hostArg(values.host)
  const session = sessionOf(values)
  const { db, repo, root, run } = openRun(positionals[0])
  try {
    // A headless stage session claims its own stages, by name, and no other.
    const pinned = pinnedStages(run)
    const wanted = (stage as Stage | undefined) ?? (pinned ? pinnedNext(db, run, pinned) ?? pinned[pinned.length - 1] : undefined)
    if (wanted !== undefined) guardPinned(run, wanted, 'begin')
    print(withRevertCheck(db, repo, positionals[0], claim(db, repo, root, positionals[0], { host, session, stage: wanted, adopt })))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit work refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}

export function submit({ positionals, values }: Args): void {
  const usage = 'usage: reviewkit submit <run> <stage> --attempt <id> [--model <id>] [--inline-reason <why>] (--host claude|codex | --no-claim)'
  const [id, stage] = positionals
  if (positionals.length !== 2 || !isStage(stage)) usageError(usage)
  const attempt = values.attempt
  if (typeof attempt !== 'string' || !attempt.trim()) usageError('--attempt is required: the attempt id work returned with the stage')
  const model = typeof values.model === 'string' ? values.model.trim() : values.model
  if (model !== undefined && !knownModel(model)) usageError('--model requires a known model ID')
  const inlineReason = inlineReasonArg(values['inline-reason'], stage)
  const noClaim = values['no-claim'] === true
  if (noClaim && values.host !== undefined) usageError('--no-claim claims nothing, so it takes no --host')
  const host = noClaim ? undefined : hostArg(values.host)
  const session = sessionOf(values)
  const { db, repo, run, root } = openRun(id)
  try {
    try { guardPinned(run, stage, 'done') } catch (error) {
      console.error(`reviewkit submit refused: ${(error as Error).message}`)
      process.exitCode = 1
      return
    }
    // A headless stage session claims only its own next stage, if it has one, and then stops: the launcher starts the next session.
    const pinned = pinnedStages(run)
    const completedBy = (a: string) => {
      const row = stagesOf(db, run.key).find((s) => s.stage === stage)
      return row?.state === 'done' && row.attempt === a
    }
    let repeated = completedBy(attempt)
    // Only a stage its spec routed to a subagent can have run inline against it. Without
    // --host, either host's routing counts: they differ only for headless Codex.
    if (!repeated && inlineReason) {
      const ctx = specContext(db, run)
      if (!(host ? [host] : (['claude', 'codex'] as const)).some((h) => runsInSubagent(run, stage, h, ctx))) {
        console.error(`reviewkit submit refused: ${stage}'s spec says inline, so --inline-reason has nothing to explain; submit without it`)
        process.exitCode = 1
        return
      }
    }
    if (!repeated) {
      try {
        // Script work inside the stage's time, recorded apart from the agent's (timings.ts, #152).
        const script = { stage, attempt }
        if (stage === 'report') {
          const problem = timed(db, run.key, 'script/render', () => renderForSubmit(db, repo, run, host ?? run.config?.host ?? 'claude', session, attempt), script)
          if (problem) throw new Refused(problem)
        }
        timed(db, run.key, 'script/checks', () => completeStage(db, run, root, stage, { model: model as string | undefined, session, attempt, inlineReason }), script)
      } catch (error) {
        if (!(error instanceof Refused)) throw error
        // An earlier submission of this attempt completed the stage while this one ran: answer as its repeat.
        if (completedBy(attempt)) repeated = true
        else {
          const now = stagesOf(db, run.key).find((s) => s.stage === stage)
          const open = now?.state === 'running' && now.attempt === attempt
          console.error(`reviewkit submit refused: ${error.message}`)
          if (open) console.error(`${stage} is still running as attempt ${attempt}: fix it and submit again, or record the blocker with stage fail ${run.id} ${stage} --attempt ${attempt} --reason "<observed error>"`)
          process.exitCode = 1
          return
        }
      }
    }
    const done = { submitted: stage, ...(repeated ? { repeated: true } : {}) }
    // Where the run stands, without claiming. Never throws: the stage may already be done.
    const status = (): Omit<WorkResult, 'run'> => {
      try {
        const after = getRun(db, repo, id)
        if (!after) return { status: 'unknown', ready: [], running: [], message: `run ${id} was removed` }
        const { status, ready, running, held } = standing(after, stagesOf(db, after.key))
        return { status, ready, running, ...(held.length ? { held } : {}) }
      } catch (error) {
        return { status: 'unknown', ready: [], running: [], message: `could not read the run: ${(error as Error).message}` }
      }
    }
    // The stage is done from here on: whatever follows, report that, never crash.
    try {
      // A repeated submission begins nothing: it returns the claim the first one made, if that stage still runs.
      if (repeated) {
        const current = getRun(db, repo, id)
        const again = noClaim || !current ? undefined : resend(db, repo, current, attempt, host!, session)
        const { run: _, ...result } = again ?? { run: run.id, ...status() }
        print(withRevertCheck(db, repo, id, { run: run.id, ...done, ...result }))
        return
      }
      // Delivered, with only closeout left: finish it when nobody is needed, else wait for the reviewer (#153).
      const settled = (stage === 'report' || stage === 'handoff') && run.mode === 'interactive' ? settleDelivery(db, repo, id) : undefined
      if (settled) {
        print({ run: run.id, ...done, ...delivery(settled, host) })
        return
      }
      // Headless Phase A ends at the report; the launcher validates the draft.
      const after = pinned ? getRun(db, repo, id) : undefined
      const following = pinned && after ? pinnedNext(db, after, pinned) : undefined
      const ready = following && standing(after!, stagesOf(db, after!.key)).ready.includes(following)
      if (noClaim || (pinned && !ready) || (run.mode === 'headless' && stage === 'report')) {
        print(withRevertCheck(db, repo, id, { run: run.id, ...done, ...status() }))
        return
      }
      const { run: _, ...result } = claim(db, repo, root, id, { host: host!, session, claimedBy: attempt, ...(following ? { stage: following } : {}) })
      print(withRevertCheck(db, repo, id, { run: run.id, ...done, ...result }))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      print({ run: run.id, ...done, ...status(), status: 'blocked', message: `${stage} is done; the next claim failed: ${message}` })
      if (!(error instanceof Refused)) process.exitCode = 1
    }
  } finally {
    db.close()
  }
}
