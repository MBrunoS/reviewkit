// What plan, audit and the revert check produced (#149, step 3): parsed from their workspace
// files when the stage is done, kept with the run, and never refusing the stage.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureRepo, openDb, SCHEMA_VERSION, type Db } from '../../../scripts/review/db'
import { stageStep, startRun } from '../../../scripts/review/run-lifecycle'
import type { Run } from '../../../scripts/review/run-records'
import { auditOutputs, listCount, planOutputs, stageOutputsOf } from '../../../scripts/review/stage-outputs'

const PLAN = `# Plan

Intent: clear

| ID | Risk | Kind | Case | Best level | From |
|---|---|---|---|---|---|
| P1 | H | changed | Given a timeout, when saving, then it retries once | service | diff:src/task.ts |
| **P2** | High | removed | Given … | unit | AC1 |
| P3 | M | new | Given … | unit | AC2 |
| P4 | L | new | Given … | e2e | AC3 |

## Noticed nearby (not this PR)
none
`

describe('planOutputs', () => {
  it('counts the case rows and the High ones', () => {
    expect(planOutputs(PLAN)).toEqual({ casesPlanned: 4, highRiskCases: 2 })
  })

  it('reads null, never zero, without a case table or a Risk column', () => {
    expect(planOutputs(null)).toEqual({ casesPlanned: null, highRiskCases: null })
    expect(planOutputs('Trivial: renames a variable.')).toEqual({ casesPlanned: null, highRiskCases: null })
    expect(planOutputs('| ID | Case |\n|---|---|\n| P1 | Given … |\n')).toEqual({ casesPlanned: 1, highRiskCases: null })
  })
})

describe('planOutputs, with more than the case table', () => {
  it('counts the first case table once, variants included, and not a later table', () => {
    const plan = PLAN.replace('| P4 | L | new | Given … | e2e | AC3 |', '| P4 | L | new | Given … | e2e | AC3 |\n| P3a | H | variant | Given … | unit | AC2 |') +
      '\n## Recap\n\n| ID | Risk |\n|---|---|\n| P1 | H |\n| P2 | H |\n'
    expect(planOutputs(plan)).toEqual({ casesPlanned: 5, highRiskCases: 3 })
  })
})

describe('listCount, as the execute gate reads none', () => {
  const count = (body: string) => listCount(`## Untested high-risk cases\n${body}\n## Findings\n- x\n`, 'Untested high-risk cases')
  it.each(['**None.**', '- **none**', '`none`', '_none_', 'None: every H case has a test.'])('reads %s as none', (body) => {
    expect(count(body)).toBe(0)
  })
  it('reads none on the heading line, counts only top-level items, and leaves prose unknown', () => {
    expect(listCount('## Untested high-risk cases: none\n', 'Untested high-risk cases')).toBe(0)
    expect(count('- P1 retry\n  - also when offline\n- P2 removed guard')).toBe(2)
    expect(count('All high-risk cases are covered.')).toBeNull()
  })
})

describe('auditOutputs', () => {
  it('reads only the skill\'s mapping line', () => {
    expect(auditOutputs('- Mapped 0 of 0 cases\nMapped: 3 of 4 plan cases have a test\n', null, 'h1')).toMatchObject({ casesMapped: 3, casesAssessed: 4 })
    expect(auditOutputs('mapped: 3 of 4 plan cases\n', null, 'h1')).toMatchObject({ casesMapped: null })
  })

  const revert = (over: object = {}) => JSON.stringify({ head: 'h1', applicable: true, summary: { 'detects-change': 3, crashed: 1, 'not-run': 0 }, ...over })

  it('reads the mapping line, the untested high-risk cases, and the revert check at this head', () => {
    const audit = 'Intent: clear\n**Mapped:** 5 of 7 plan cases have a test\n\n## Untested high-risk cases\n- P1 retry after a timeout\n- P2 removed guard\n\n## Findings\n'
    expect(auditOutputs(audit, revert(), 'h1')).toEqual({
      casesMapped: 5, casesAssessed: 7, untestedHighRisk: 2, revertTests: { 'detects-change': 3, crashed: 1, 'not-run': 0 },
    })
  })

  it('reads an explicit none as zero, and anything missing as null', () => {
    expect(auditOutputs('## Untested high-risk cases\nnone\n', null, 'h1')).toEqual({ casesMapped: null, casesAssessed: null, untestedHighRisk: 0, revertTests: null })
    expect(auditOutputs(null, null, 'h1')).toEqual({ casesMapped: null, casesAssessed: null, untestedHighRisk: null, revertTests: null })
    // A bare heading is an unfinished audit, not none.
    expect(listCount('## Untested high-risk cases\n\n## Findings\n- x', 'Untested high-risk cases')).toBeNull()
  })

  it('leaves out a revert check of another head, one that did not apply, or one it cannot read', () => {
    expect(auditOutputs('', revert({ head: 'h0' }), 'h1').revertTests).toBeNull()
    expect(auditOutputs('', revert({ applicable: false }), 'h1').revertTests).toBeNull()
    expect(auditOutputs('', '{not json', 'h1').revertTests).toBeNull()
  })
})

describe('recorded when the stage is done', () => {
  let dir: string
  let db: Db
  let repo: number
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-outputs-'))
    db = openDb(join(dir, 'state.db'))
    repo = ensureRepo(db, 'example.com/o/r')
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const start = (): Run => {
    const result = startRun(db, { repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in result)) throw new Error('expected a new run')
    mkdirSync(join(dir, result.started.workspace), { recursive: true })
    return result.started
  }
  const write = (run: Run, file: string, text: string) => writeFileSync(join(dir, run.workspace, file), text)

  it('keeps what plan and audit produced, and only the last result of a stage done again', () => {
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    const run = start()
    stageStep(db, run.key, 'begin', 'plan')
    write(run, 'plan.md', PLAN)
    stageStep(db, run.key, 'done', 'plan')
    stageStep(db, run.key, 'begin', 'audit')
    write(run, 'audit.md', 'Mapped: 1 of 4 plan cases have a test\n## Untested high-risk cases\n- P1\n')
    stageStep(db, run.key, 'fail', 'audit', 'worker died')
    stageStep(db, run.key, 'begin', 'audit')
    write(run, 'audit.md', 'Mapped: 3 of 4 plan cases have a test\n## Untested high-risk cases\nnone\n')
    write(run, 'revert-check.json', JSON.stringify({ head: 'h1', applicable: true, summary: { 'detects-change': 2 } }))
    stageStep(db, run.key, 'done', 'audit')
    expect(stageOutputsOf(db, run.key)).toEqual({
      plan: { casesPlanned: 4, highRiskCases: 2 },
      audit: { casesMapped: 3, casesAssessed: 4, untestedHighRisk: 0, revertTests: { 'detects-change': 2 } },
    })
  })

  it('completes the stage when its outputs are missing, and records them as unknown', () => {
    const run = start()
    stageStep(db, run.key, 'begin', 'plan')
    rmSync(join(dir, run.workspace), { recursive: true, force: true })
    expect(stageStep(db, run.key, 'done', 'plan')).toBeTruthy()
    expect(stageOutputsOf(db, run.key)).toEqual({ plan: { casesPlanned: null, highRiskCases: null } })
  })

  it('upgrades a database from before stage outputs, and deletes them with their run', () => {
    const run = start()
    db.exec('DROP TABLE stage_outputs; PRAGMA user_version = 23;')
    db.close()
    db = openDb(join(dir, 'state.db'))
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(stageOutputsOf(db, run.key)).toEqual({})
    stageStep(db, run.key, 'begin', 'plan')
    write(run, 'plan.md', PLAN)
    stageStep(db, run.key, 'done', 'plan')
    db.prepare('DELETE FROM stages WHERE run = ?').run(run.key)
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM stage_outputs').get()).toEqual({ n: 0 })
  })
})
