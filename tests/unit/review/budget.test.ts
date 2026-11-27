import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assess, budgetNote, checkpoint, continueBudget, finishBudget, type Measure } from '../../../scripts/review/budget'
import { uncheckedOf } from '../../../scripts/review/evidence'
import { claim } from '../../../scripts/review/work'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { stagesOf, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'

const pending = (...stages: string[]) => (['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'] as const)
  .map((stage) => ({ stage, state: stages.includes(stage) ? 'pending' : 'done' }))
const base = { decision: null, mode: 'interactive' as const, policy: 'skip-optional' as const, stages: pending('execute', 'nearby', 'report') }

describe('assess', () => {
  it('has nothing to check without a token budget, and never blocks on missing measurements', () => {
    expect(assess({ ...base, tokens: null, used: 5 }).status).toMatchObject({ state: 'none', decisionRequired: false })
    expect(assess({ ...base, tokens: 100, used: null }).status).toMatchObject({ state: 'unmeasured', decisionRequired: false })
    expect(assess({ ...base, tokens: 100, used: 99 }).status).toMatchObject({ state: 'within', decisionRequired: false })
  })

  it('asks an interactive reviewer once, only while optional work remains', () => {
    const spent = assess({ ...base, tokens: 100, used: 100 })
    expect(spent).toMatchObject({ action: null, status: { state: 'spent', decisionRequired: true, optionalPending: ['execute', 'nearby'] } })
    expect(assess({ ...base, tokens: 100, used: 150, decision: 'finish' }).status.decisionRequired).toBe(false)
    expect(assess({ ...base, tokens: 100, used: 150, stages: pending('report') }).status).toMatchObject({ state: 'spent', decisionRequired: false })
  })

  it('applies the headless policy without asking', () => {
    const headless = { ...base, mode: 'headless' as const, tokens: 100, used: 120 }
    expect(assess(headless)).toMatchObject({ action: 'skip-optional', status: { decisionRequired: false } })
    expect(assess({ ...headless, policy: 'continue' }).action).toBe('continue')
    expect(assess({ ...headless, decision: 'finish' }).action).toBeNull()
  })

  it('says which limits are enforceable', () => {
    expect(assess({ ...base, tokens: 1, used: 0 }).status.enforcement).toMatch(/soft.*can overshoot.*no hard token or money cap/)
  })
})

describe('budget checkpoints', () => {
  let dir: string
  let db: Db
  let repo: number
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-budget-'))
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const config = (tokens: number | null, headless: 'skip-optional' | 'continue' = 'skip-optional'): RunConfig => ({
    schema: 1, version: '0', host: 'claude', diffBytes: 1, subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    budget: { tokens, limits: DEFAULT_SETTINGS.budget.limits, headless },
  })
  const start = (over: Partial<StartRun> = {}): Run => {
    const result = startRun(db, { repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {}, config: config(1000), ...over })
    if (!('started' in result)) throw new Error('expected a new run')
    return result.started
  }
  const throughAudit = (run: Run) => {
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      stageStep(db, run.key, 'begin', stage)
      stageStep(db, run.key, 'done', stage)
    }
  }
  const used = (n: number | null): Measure => () => ({ used: n, gaps: [] })
  const state = (run: Run, stage: string) => stagesOf(db, run.key).find((row) => row.stage === stage)

  it('does not read usage when the run has no token budget', () => {
    const run = start({ config: config(null) })
    expect(checkpoint(db, run, () => { throw new Error('read logs') })).toMatchObject({ state: 'none' })
    expect(budgetNote(db, run)).toBe('')
  })

  it('skips optional work in a headless run whose budget is spent, and says so in the report', () => {
    const run = start({ mode: 'headless' })
    throughAudit(run)
    const status = checkpoint(db, run, used(1500))
    expect(status).toMatchObject({ state: 'spent', decision: 'finish', decisionRequired: false, optionalPending: [] })
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'review budget spent (~2k of 1k input tokens)' })
    expect(state(run, 'nearby')?.state).toBe('skipped')
    expect(state(run, 'report')?.state).toBe('pending')
    // The structured export must say which investigation the budget curtailed, not only the Markdown.
    expect(uncheckedOf(db, run.key)).toEqual([
      { stage: 'execute', what: 'no high-risk case was probed on the running app: review budget spent (~2k of 1k input tokens)', reason: 'budget', required: false },
      { stage: 'nearby', what: 'nearby leads were not investigated: review budget spent (~2k of 1k input tokens)', reason: 'budget', required: false },
    ])
    checkpoint(db, run, used(1600))
    expect(uncheckedOf(db, run.key)).toHaveLength(2)
    expect(budgetNote(db, run)).toMatch(/^Review budget: ~2k of 1k input tokens \(soft limit, checked between stages\); optional work stopped$/)
  })

  it('lets a headless policy continue past the budget, recording the overrun', () => {
    const run = start({ mode: 'headless', config: config(1000, 'continue') })
    throughAudit(run)
    expect(checkpoint(db, run, used(1500)).decision).toBe('continue')
    expect(state(run, 'execute')?.state).toBe('pending')
    expect(budgetNote(db, run)).toMatch(/continued past it$/)
  })

  it('waits for an interactive decision, then follows it', () => {
    const run = start()
    throughAudit(run)
    expect(checkpoint(db, run, used(400)).decisionRequired).toBe(false)
    expect(checkpoint(db, run, used(1200))).toMatchObject({ state: 'spent', decisionRequired: true })
    expect(state(run, 'execute')?.state).toBe('pending')

    expect(() => continueBudget(db, run, 1100, 1200)).toThrow(Refused)
    expect(continueBudget(db, run, 3000, 1200)).toMatchObject({ tokens: 3000, state: 'within', decision: null })
    expect(checkpoint(db, run, used(1300)).decisionRequired).toBe(false)
    // Spending the revised budget asks again.
    expect(checkpoint(db, run, used(3100)).decisionRequired).toBe(true)

    expect(finishBudget(db, run, 3100)).toMatchObject({ decision: 'finish', decisionRequired: false, optionalPending: [] })
    expect(state(run, 'nearby')).toMatchObject({ state: 'skipped', reason: 'reviewer finished at the review budget (~3k of 3k input tokens)' })
    expect(checkpoint(db, run, used(3200)).decisionRequired).toBe(false)
  })

  it('asks for the budget decision before adopting a running stage, as before claiming one', () => {
    const run = start()
    throughAudit(run)
    stageStep(db, run.key, 'begin', 'execute')
    const before = state(run, 'execute')!.attempt
    expect(claim(db, repo, dir, run.id, { host: 'claude', stage: 'execute', adopt: true, measure: used(1200) }))
      .toMatchObject({ status: 'decision', ready: [], running: ['execute'], budget: { state: 'spent', decisionRequired: true } })
    expect(state(run, 'execute')).toMatchObject({ state: 'running', attempt: before })
    expect(claim(db, repo, dir, run.id, { host: 'claude', measure: used(1200) })).toMatchObject({ status: 'decision' })
    expect(state(run, 'nearby')?.state).toBe('pending')
  })

  it('records the stages a reviewer stops as unchecked work too', () => {
    const run = start()
    throughAudit(run)
    finishBudget(db, run, null)
    expect(uncheckedOf(db, run.key).map(({ stage, reason }) => `${stage} ${reason}`)).toEqual(['execute budget', 'nearby budget'])
  })

  it('keeps a budget raised while the checkpoint was scanning logs', () => {
    const run = start()
    throughAudit(run)
    // Another session runs `budget --continue` while this checkpoint reads the logs.
    const racing: Measure = (_db, current) => {
      continueBudget(db, current, 5000, 1200)
      return { used: 1200, gaps: [] }
    }
    expect(checkpoint(db, run, racing)).toMatchObject({ tokens: 5000, state: 'within', decisionRequired: false })
    expect(checkpoint(db, run, used(1300))).toMatchObject({ tokens: 5000, state: 'within' })
    expect(state(run, 'execute')?.state).toBe('pending')
  })

  it('never skips a stage that has already begun', () => {
    const run = start({ mode: 'headless' })
    throughAudit(run)
    stageStep(db, run.key, 'begin', 'execute')
    checkpoint(db, run, used(5000))
    expect(state(run, 'execute')?.state).toBe('running')
    expect(state(run, 'nearby')?.state).toBe('skipped')
  })
})
