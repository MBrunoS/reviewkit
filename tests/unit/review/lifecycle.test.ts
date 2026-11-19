import { dropOwnershipColumns } from '../../fixtures/state-schema'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { baselineFindings, findingStats, recordDecision, recordLifecycle, runStatus, withdrawnFindings } from '../../../scripts/review/lifecycle'
import { ensureRepo, getRun, openDb, Refused, stageStep, startRun, type Db, type Run, type StartRun } from '../../../scripts/review/state'

let dir: string
let path: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-lifecycle-'))
  path = join(dir, 'state.db')
  db = openDb(path)
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const start = (over: Partial<StartRun> = {}): Run => {
  const result = startRun(db, {
    repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, ...over,
  })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

function reportDone(run: Run) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage)
    stageStep(db, run.key, 'done', stage)
  }
  stageStep(db, run.key, 'skip', 'execute', 'off')
  stageStep(db, run.key, 'skip', 'nearby', 'off')
  stageStep(db, run.key, 'begin', 'report')
  stageStep(db, run.key, 'done', 'report')
  stageStep(db, run.key, 'skip', 'handoff', 'off')
  stageStep(db, run.key, 'begin', 'finish')
}

/** Finish as `stage done <run> finish` does, recording the lifecycle inside the same step. */
const finish = (run: Run, track = true) =>
  stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => track && recordLifecycle(db, current) })

const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})

describe('finding lifecycle', () => {
  it('derives new, still there and resolved against the baseline and keeps filed and dismissed', () => {
    const first = start()
    const filed = addFinding(db, repo, first.id, input())
    const dismissed = addFinding(db, repo, first.id, input({ rule: 'naming', quote: 'let x' }))
    const fixed = addFinding(db, repo, first.id, input({ rule: 'tests', quote: 'it.skip(' }))
    expect(() => recordDecision(db, first, [filed.findingId], 'filed')).toThrow(/no completed report/)
    reportDone(first)
    expect(() => recordDecision(db, first, ['nope'], 'filed')).toThrow(Refused)
    recordDecision(db, first, [filed.findingId], 'filed', 'https://example.com/issues/1')
    recordDecision(db, first, [dismissed.findingId], 'filed')
    recordDecision(db, first, [dismissed.findingId], 'dismissed', 'Intentional short name.')
    finish(first)
    expect(runStatus(db, getRun(db, repo, first.id)!)).toMatchObject({
      tracked: true,
      findings: [
        { findingId: filed.findingId, status: 'new', decision: 'filed', reason: 'https://example.com/issues/1' },
        { findingId: dismissed.findingId, status: 'new', decision: 'dismissed', reason: 'Intentional short name.' },
        { findingId: fixed.findingId, status: 'new', decision: null },
      ],
      resolved: [],
    })

    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    expect(baselineFindings(db, second)).toEqual({
      open: [
        expect.objectContaining({ findingId: filed.findingId, status: 'filed', run: first.id, quote: 'task.save()' }),
        expect.objectContaining({ findingId: fixed.findingId, status: 'new' }),
      ],
      dismissed: [expect.objectContaining({ findingId: dismissed.findingId, status: 'dismissed', reason: 'Intentional short name.' })],
    })
    const moved = addFinding(db, repo, second.id, input({ startLine: 30, endLine: 31 }))
    expect(moved.findingId).toBe(filed.findingId)
    const added = addFinding(db, repo, second.id, input({ rule: 'logging', quote: 'console.log(' }))
    reportDone(second)
    finish(second)
    const status = runStatus(db, getRun(db, repo, second.id)!)
    expect(status.findings).toMatchObject([
      { findingId: filed.findingId, status: 'still there', startLine: 30 },
      { findingId: added.findingId, status: 'new' },
    ])
    // Not raised again: the fixed one is resolved, the dismissed one stays dismissed.
    expect(status.resolved).toEqual([expect.objectContaining({ findingId: fixed.findingId, rule: 'tests' })])
    expect(baselineFindings(db, start({ head: 'h3', base: 'h2', incremental: true, previous: second.id })).dismissed)
      .toEqual([expect.objectContaining({ findingId: dismissed.findingId })])

    expect(findingStats(db, repo)).toEqual({
      schema: 1,
      runs: { tracked: 2, untracked: 0 },
      byRule: [
        { rule: 'logging', findings: 1, filed: 0, dismissed: 0, resolved: 0, unknown: 0 },
        { rule: 'naming', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0 },
        { rule: 'retry', findings: 1, filed: 1, dismissed: 0, resolved: 0, unknown: 0 },
        { rule: 'tests', findings: 1, filed: 0, dismissed: 0, resolved: 1, unknown: 0 },
      ],
      byModel: [{ model: 'unknown', findings: 4, filed: 1, dismissed: 1, resolved: 1, unknown: 0 }],
    })
  })

  it('does not resolve findings a rerun at the same head left out, and repeats finish safely', () => {
    const first = start()
    const kept = addFinding(db, repo, first.id, input())
    reportDone(first)
    finish(first)
    const rerun = start()
    reportDone(rerun)
    recordLifecycle(db, rerun)
    finish(rerun)
    expect(runStatus(db, getRun(db, repo, rerun.id)!)).toMatchObject({ tracked: true, findings: [], resolved: [] })
    expect(baselineFindings(db, { ...rerun, seq: rerun.seq + 1 }).open).toEqual([expect.objectContaining({ findingId: kept.findingId, status: 'new' })])
    expect(db.prepare('SELECT COUNT(*) AS n FROM finding_status').get()).toEqual({ n: 1 })
  })

  it('lists a finding dismissed at finish and then removed from the final review as withdrawn, still new', () => {
    const first = start()
    const kept = addFinding(db, repo, first.id, input())
    const noise = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'let x' }))
    reportDone(first)
    recordDecision(db, first, [noise.findingId], 'dismissed', 'Intended.')
    db.prepare('DELETE FROM findings WHERE run = ? AND finding_id = ?').run(first.key, noise.findingId)
    finish(first)
    const done = getRun(db, repo, first.id)!
    expect(runStatus(db, done).findings.map(({ findingId }) => findingId)).toEqual([kept.findingId])
    expect(withdrawnFindings(db, done)).toEqual([expect.objectContaining({
      findingId: noise.findingId, track: noise.findingId, rule: 'noise', status: 'new', decision: 'dismissed', reason: 'Intended.',
    })])
  })

  it('records a late decision on a finished run under its track', () => {
    const first = start()
    const saved = addFinding(db, repo, first.id, input())
    reportDone(first)
    finish(first)
    recordDecision(db, getRun(db, repo, first.id)!, [saved.findingId], 'dismissed')
    expect(findingStats(db, repo).byRule).toEqual([{ rule: 'retry', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0 }])
  })
})

describe('upgrading to finding statuses', () => {
  it('keeps existing findings, shows them as unknown, and matches them instead of calling them new', () => {
    const first = start()
    const saved = addFinding(db, repo, first.id, input())
    reportDone(first)
    finish(first, false)
    dropOwnershipColumns(db)
    db.exec('DROP TABLE run_estimates; DROP TABLE finding_status; ALTER TABLE runs DROP COLUMN findings_tracked_at; PRAGMA user_version = 13;')
    db.close()
    db = openDb(path)
    const old = getRun(db, repo, first.id)!
    expect(runStatus(db, old)).toMatchObject({ tracked: false, findings: [{ findingId: saved.findingId, status: 'unknown', decision: null }] })
    expect(findingStats(db, repo)).toMatchObject({
      runs: { tracked: 0, untracked: 1 },
      byRule: [{ rule: 'retry', findings: 0, unknown: 1 }],
    })

    const next = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    expect(baselineFindings(db, next).open).toEqual([expect.objectContaining({ findingId: saved.findingId, status: 'unknown', run: first.id })])
    addFinding(db, repo, next.id, input({ startLine: 8, endLine: 9 }))
    reportDone(next)
    finish(next)
    expect(runStatus(db, getRun(db, repo, next.id)!).findings).toMatchObject([{ findingId: saved.findingId, status: 'still there' }])
    expect(findingStats(db, repo)).toMatchObject({
      runs: { tracked: 1, untracked: 1 },
      byRule: [{ rule: 'retry', findings: 1, unknown: 0 }],
    })
  })
})
