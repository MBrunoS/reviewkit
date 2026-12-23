import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assess, budgetNote, checkpoint, continueBudget, finishBudget, type Decision, type Measure } from '../../../scripts/review/budget'
import { uncheckedOf } from '../../../scripts/review/evidence'
import { claim } from '../../../scripts/review/work'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { stagesOf, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'

const pending = (...stages: string[]) => (['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'] as const)
  .map((stage) => ({ stage, state: stages.includes(stage) ? 'pending' : 'done' }))
const base = { decision: null as Decision | null, stages: pending('execute', 'nearby', 'report') }

describe('assess', () => {
  it('has nothing to check without a token budget, and never blocks on missing measurements', () => {
    expect(assess({ ...base, tokens: null, used: 5 })).toMatchObject({ state: 'none', decisionRequired: false })
    expect(assess({ ...base, tokens: 100, used: null })).toMatchObject({ state: 'unmeasured', decisionRequired: false })
    expect(assess({ ...base, tokens: 100, used: 99 })).toMatchObject({ state: 'within', decisionRequired: false })
  })

  it('asks the reviewer once, only while optional work remains', () => {
    const spent = assess({ ...base, tokens: 100, used: 100 })
    expect(spent).toMatchObject({ state: 'spent', decisionRequired: true, optionalPending: ['execute', 'nearby'] })
    expect(assess({ ...base, tokens: 100, used: 150, decision: 'finish' }).decisionRequired).toBe(false)
    expect(assess({ ...base, tokens: 100, used: 150, stages: pending('report') })).toMatchObject({ state: 'spent', decisionRequired: false })
  })

  it('says which limits are enforceable', () => {
    expect(assess({ ...base, tokens: 1, used: 0 }).enforcement).toMatch(/soft.*can overshoot.*no hard token or money cap/)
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

  const config = (tokens: number | null): RunConfig => ({
    schema: 1, version: '0', host: 'claude', diffBytes: 1, subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models,
    budget: { tokens, limits: DEFAULT_SETTINGS.budget.limits },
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

  it('waits for the reviewer\'s decision, then follows it', () => {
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

  it('says in the report that the reviewer stopped optional work at the budget', () => {
    const run = start()
    throughAudit(run)
    finishBudget(db, run, 1500)
    expect(state(run, 'execute')).toMatchObject({ state: 'skipped', reason: 'reviewer finished at the review budget (~2k of 1k input tokens)' })
    expect(state(run, 'report')?.state).toBe('pending')
    expect(budgetNote(db, run)).toMatch(/^Review budget: ~2k of 1k input tokens \(soft limit, checked between stages\); optional work stopped$/)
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
    const run = start()
    throughAudit(run)
    stageStep(db, run.key, 'begin', 'execute')
    finishBudget(db, run, 5000)
    expect(state(run, 'execute')?.state).toBe('running')
    expect(state(run, 'nearby')?.state).toBe('skipped')
  })
})
