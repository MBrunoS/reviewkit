/**
 * Review budgets: bounded optional work, with an explicit stopping point.
 *
 *   reviewkit budget <run> [--json]          the run's budget and what it has used
 *   reviewkit budget <run> --continue <n>    raise the token budget to n input tokens
 *   reviewkit budget <run> --finish          stop optional work; the report says what went unchecked
 *
 * Two kinds of limit, and only one is a number the CLI can check:
 * - Investigation limits (extra files, nearby leads, probes, hand-off checks)
 *   go to each stage in its spec. The stage follows them; nothing can count
 *   the files an agent opens.
 * - The token budget is soft. `next` measures usage from the host logs at
 *   each stage boundary, so a stage that is already running can overshoot it.
 *   It is never a hard token or money cap.
 *
 * When the budget is spent, optional work (nearby, execute) can stop. An
 * interactive run asks the reviewer once: one ReviewKit drives stops there and
 * waits for the TUI to ask (#161). A headless run follows the policy chosen in
 * settings and never waits. Required work (plan, explain, audit,
 * report) is never skipped for budget: a report always says what it did not check.
 */
import { usageError, type Args } from './args'
import { openRun } from './run-context'
import type { Stage } from './runs'
import { recordUnchecked } from './evidence'
import { transaction, type Db } from './db'
import { getRun, stagesOf, type Run } from './run-records'
import { assertCoordinator, clearBudgetWait, Refused, stageStep } from './run-lifecycle'
import { inputOf } from './logs'
import { formatTokens } from './usage-format'
import { BUDGET_FINISHED, BUDGET_SPENT } from './skip-reasons'
import { collectUsage } from './usage'
import { timed } from './timings'
import type { UserSettings } from './settings'

/** Optional investigation that a spent budget stops. */
export const OPTIONAL_WORK: readonly Stage[] = ['nearby', 'execute', 'second-explain', 'lenses']

export const ENFORCEMENT = 'Investigation limits are instructions each stage follows. The token budget is soft: the CLI checks it between stages, and a running stage can overshoot it. There is no hard token or money cap.'

export type BudgetState = 'none' | 'within' | 'spent' | 'unmeasured'
export type Decision = 'continue' | 'finish'

export interface BudgetStatus {
  /** Soft input-token budget, or null for none. */
  tokens: number | null
  /** Input tokens measured from host logs, or null when nothing could be measured. */
  used: number | null
  state: BudgetState
  decision: Decision | null
  /** The interactive reviewer must choose before optional work continues. */
  decisionRequired: boolean
  /** Optional stages not yet begun. */
  optionalPending: Stage[]
  gaps: string[]
  enforcement: string
}

/** What a stage boundary should do. Pure. */
export function assess(input: {
  tokens: number | null
  used: number | null
  decision: Decision | null
  mode: Run['mode']
  policy: UserSettings['budget']['headless']
  stages: { stage: Stage; state: string }[]
  gaps?: string[]
}): { status: BudgetStatus; action: null | 'skip-optional' | 'continue' } {
  const optionalPending = input.stages.filter(({ stage, state }) => OPTIONAL_WORK.includes(stage) && (state === 'pending' || state === 'failed')).map(({ stage }) => stage)
  const state: BudgetState = input.tokens === null ? 'none' : input.used === null ? 'unmeasured' : input.used >= input.tokens ? 'spent' : 'within'
  const undecided = state === 'spent' && input.decision === null
  const action = !undecided || input.mode !== 'headless' ? null : input.policy === 'continue' ? 'continue' : 'skip-optional'
  return {
    status: {
      tokens: input.tokens, used: input.used, state, decision: input.decision,
      // Nothing to choose once no optional work remains: the report notes the overrun.
      decisionRequired: undecided && input.mode === 'interactive' && optionalPending.length > 0,
      optionalPending, gaps: input.gaps ?? [], enforcement: ENFORCEMENT,
    },
    action,
  }
}

interface BudgetRow { tokens: number | null; decision: Decision | null; used: number | null }

export function budgetRowOf(db: Db, run: number): BudgetRow | undefined {
  return db.prepare('SELECT tokens, decision, used FROM run_budgets WHERE run = ?').get(run) as BudgetRow | undefined
}

function saveBudget(db: Db, run: number, row: BudgetRow): void {
  db.prepare(
    `INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (run) DO UPDATE SET tokens = excluded.tokens, decision = excluded.decision, used = excluded.used, updated_at = excluded.updated_at`,
  ).run(run, row.tokens, row.decision, row.used, new Date().toISOString())
}

/** The run's token budget: a revision by the reviewer, else the one settled at start. */
export const tokensOf = (db: Db, run: Run): number | null => {
  const row = budgetRowOf(db, run.key)
  return row ? row.tokens : run.config?.budget?.tokens ?? null
}

export type Measure = (db: Db, run: Run) => { used: number | null; gaps: string[] }

export const measureFromLogs: Measure = (db, run) => {
  // A full read of the host logs (#151): script time, recorded as such (#152).
  const collection = timed(db, run.key, 'script/usage', () => collectUsage(db, run))
  return { used: collection.summary ? inputOf(collection.summary.total.tokens) : null, gaps: collection.gaps }
}

export const skipReason = (status: Pick<BudgetStatus, 'used' | 'tokens'>, chosen: boolean) =>
  `${chosen ? BUDGET_FINISHED : BUDGET_SPENT}${status.used !== null && status.tokens !== null ? ` (~${formatTokens(status.used)} of ${formatTokens(status.tokens)} input tokens)` : ''}`

/**
 * Skip the optional stages not yet begun, and record each as unchecked work,
 * so `review.json` coverage says which investigation the budget curtailed.
 * Begun stages finish: the budget is checked only between stages.
 */
function stopOptional(db: Db, run: Run, stages: Stage[], reason: string): void {
  for (const stage of stages) {
    stageStep(db, run.key, 'skip', stage, reason, { session: process.env.REVIEWKIT_SESSION })
    recordUnchecked(db, run.key, stage, `${STAGE_WORK[stage] ?? stage}: ${reason}`, 'budget')
  }
}

const STAGE_WORK: Partial<Record<Stage, string>> = {
  'second-explain': 'no independent second explanation was compared',
  lenses: 'the focused Ultra lenses were skipped',
  nearby: 'nearby leads were not investigated',
  execute: 'no high-risk case was probed on the running app',
}

/**
 * The mode the budget acts for: the run's own. A run ReviewKit drives is
 * interactive: nobody in its sessions asks, so its launcher stops at the
 * checkpoint and the TUI asks the person (#161, `parkForBudget`).
 */
const budgetMode = (run: Run): Run['mode'] => run.mode
const policyOf = (run: Run) => run.config?.budget?.headless ?? 'skip-optional'

/**
 * The check at a stage boundary. Reads host logs only when the run has a
 * token budget. A headless run applies its policy here; an interactive run
 * returns `decisionRequired` for the coordinator to ask.
 *
 * Usage is measured before taking the write lock: scanning logs is slow. The
 * budget and decision are then read again under the lock, so a reviewer who
 * raised the budget during the scan isn't overwritten or asked again.
 */
function checkBudgetOwner(db: Db, run: Run): void {
  const current = getRun(db, run.repo, run.id)
  if (!current || current.state !== 'active') throw new Refused(`run ${run.id} is no longer active`)
  assertCoordinator(current, process.env.REVIEWKIT_SESSION)
}

export function checkpoint(db: Db, run: Run, measure: Measure = measureFromLogs): BudgetStatus {
  const stages = () => stagesOf(db, run.key)
  if (tokensOf(db, run) === null || run.state !== 'active') {
    const row = budgetRowOf(db, run.key)
    return assess({ tokens: tokensOf(db, run), used: row?.used ?? null, decision: row?.decision ?? null, mode: budgetMode(run), policy: policyOf(run), stages: stages() }).status
  }
  const { used: measured, gaps } = measure(db, run)
  return transaction(db, () => {
    checkBudgetOwner(db, run)
    const tokens = tokensOf(db, run)
    const row = budgetRowOf(db, run.key)
    const decision = row?.decision ?? null
    const used = measured ?? row?.used ?? null
    if (tokens === null) return assess({ tokens, used, decision, mode: budgetMode(run), policy: policyOf(run), stages: stages(), gaps }).status
    const { status, action } = assess({ tokens, used: measured, decision, mode: budgetMode(run), policy: policyOf(run), stages: stages(), gaps })
    let next = decision
    if (action === 'skip-optional') {
      stopOptional(db, run, status.optionalPending, skipReason(status, false))
      next = 'finish'
    } else if (action === 'continue') next = 'continue'
    saveBudget(db, run.key, { tokens, decision: next, used })
    return next === decision ? status : assess({ tokens, used: measured, decision: next, mode: budgetMode(run), policy: policyOf(run), stages: stages(), gaps }).status
  })
}

/**
 * Whether the run's last checkpoint left a decision for the person, from what
 * it recorded (no log read): spent, undecided, optional work left. What a
 * driven run's launcher checks when its sessions stop short of the report.
 */
export function decisionPending(db: Db, run: Run): boolean {
  const row = budgetRowOf(db, run.key)
  return assess({ tokens: tokensOf(db, run), used: row?.used ?? null, decision: row?.decision ?? null, mode: budgetMode(run), policy: policyOf(run), stages: stagesOf(db, run.key) }).status.decisionRequired
}

export function continueBudget(db: Db, run: Run, tokens: number, used: number | null): BudgetStatus {
  if (used !== null && tokens <= used) throw new Refused(`the run has already used ~${formatTokens(used)} input tokens; choose a budget above that`)
  return transaction(db, () => {
    checkBudgetOwner(db, run)
    // A new budget clears the earlier decision, so spending it asks again.
    saveBudget(db, run.key, { tokens, decision: null, used: used ?? budgetRowOf(db, run.key)?.used ?? null })
    clearBudgetWait(db, run.key)
    return assess({ tokens, used, decision: null, mode: budgetMode(run), policy: policyOf(run), stages: stagesOf(db, run.key) }).status
  })
}

export function finishBudget(db: Db, run: Run, used: number | null): BudgetStatus {
  return transaction(db, () => {
    checkBudgetOwner(db, run)
    const tokens = tokensOf(db, run)
    const pending = assess({ tokens, used, decision: null, mode: budgetMode(run), policy: 'skip-optional', stages: stagesOf(db, run.key) }).status
    stopOptional(db, run, pending.optionalPending, skipReason({ used, tokens }, true))
    saveBudget(db, run.key, { tokens, decision: 'finish', used: used ?? budgetRowOf(db, run.key)?.used ?? null })
    clearBudgetWait(db, run.key)
    return assess({ tokens, used, decision: 'finish', mode: budgetMode(run), policy: 'skip-optional', stages: stagesOf(db, run.key) }).status
  })
}

/** The report's budget line, or '' when the budget never constrained the review. */
export function budgetNote(db: Db, run: Run): string {
  const row = budgetRowOf(db, run.key)
  const tokens = tokensOf(db, run)
  if (!row || tokens === null || (row.decision === null && (row.used === null || row.used < tokens))) return ''
  const used = row.used === null ? 'usage unmeasured' : `~${formatTokens(row.used)} of ${formatTokens(tokens)} input tokens`
  const what = row.decision === 'finish' ? 'optional work stopped' : row.decision === 'continue' ? 'continued past it' : 'spent'
  return `Review budget: ${used} (soft limit, checked between stages); ${what}`
}

export function describeBudget(status: BudgetStatus, id: string): string {
  if (status.state === 'none') return `run ${id} has no token budget. ${ENFORCEMENT}`
  const used = status.used === null ? 'unmeasured' : `~${formatTokens(status.used)}`
  const lines = [`run ${id}: ${used} of ${formatTokens(status.tokens!)} input tokens (${status.state}${status.decision ? `, ${status.decision}` : ''})`]
  if (status.decisionRequired) {
    lines.push(`Budget spent with optional work left (${status.optionalPending.join(', ')}). Continue with \`reviewkit budget ${id} --continue <tokens>\`, or finish with \`reviewkit budget ${id} --finish\`.`)
  }
  lines.push(...status.gaps.map((gap) => `  ${gap}`))
  return lines.join('\n')
}

export function main({ positionals, values }: Args): void {
  const raise = typeof values.continue === 'string' ? values.continue : undefined
  if (positionals.length !== 1 || (raise !== undefined && values.finish)) {
    usageError('usage: reviewkit budget <run> [--json] | budget <run> --continue <tokens> | budget <run> --finish')
  }
  const tokens = raise === undefined ? undefined : Number(raise.replace(/[_,]/g, ''))
  if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens <= 0)) usageError('--continue needs a positive whole number of input tokens')
  const { db, repo, run: opened } = openRun(positionals[0])
  try {
    const run = getRun(db, repo, opened.id)!
    if ((tokens !== undefined || values.finish) && run.state !== 'active') throw new Refused(`run ${run.id} is ${run.state}`)
    let status: BudgetStatus
    if (tokens !== undefined || values.finish) {
      const { used } = measureFromLogs(db, run)
      status = tokens !== undefined ? continueBudget(db, run, tokens, used) : finishBudget(db, run, used)
    } else status = checkpoint(db, run)
    console.log(values.json ? JSON.stringify({ run: run.id, ...status }, null, 2) : describeBudget(status, run.id))
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    console.error(`reviewkit budget refused: ${error.message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}
