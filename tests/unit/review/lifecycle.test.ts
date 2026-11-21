import { dropDismissalKinds, dropOwnershipColumns } from '../../fixtures/state-schema'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { baselineFindings, citesLocation, findingStats, recordDecision, recordLifecycle, runStatus, withdrawnFindings } from '../../../scripts/review/lifecycle'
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

/** Dismissal counts by kind, zero unless given. */
const kinds = (over: Partial<Record<'contradicted' | 'decided' | 'not-worth-it' | 'unknown', number>> = {}) =>
  ({ contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0, ...over })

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
    recordDecision(db, first, [dismissed.findingId], 'dismissed', 'Intentional short name.', 'not-worth-it')
    finish(first)
    expect(runStatus(db, getRun(db, repo, first.id)!)).toMatchObject({
      tracked: true,
      findings: [
        { findingId: filed.findingId, status: 'new', decision: 'filed', reason: 'https://example.com/issues/1' },
        { findingId: dismissed.findingId, status: 'new', decision: 'dismissed', reason: 'Intentional short name.', dismissalKind: 'not-worth-it' },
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
      dismissed: [expect.objectContaining({ findingId: dismissed.findingId, status: 'dismissed', reason: 'Intentional short name.', dismissalKind: 'not-worth-it' })],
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
        { rule: 'logging', findings: 1, filed: 0, dismissed: 0, resolved: 0, unknown: 0, dismissedByKind: kinds() },
        { rule: 'naming', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0, dismissedByKind: kinds({ 'not-worth-it': 1 }) },
        { rule: 'retry', findings: 1, filed: 1, dismissed: 0, resolved: 0, unknown: 0, dismissedByKind: kinds() },
        { rule: 'tests', findings: 1, filed: 0, dismissed: 0, resolved: 1, unknown: 0, dismissedByKind: kinds() },
      ],
      byModel: [{ model: 'unknown', findings: 4, filed: 1, dismissed: 1, resolved: 1, unknown: 0, dismissedByKind: kinds({ 'not-worth-it': 1 }) }],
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
    recordDecision(db, first, [noise.findingId], 'dismissed', 'Intended.', 'decided')
    db.prepare('DELETE FROM findings WHERE run = ? AND finding_id = ?').run(first.key, noise.findingId)
    finish(first)
    const done = getRun(db, repo, first.id)!
    expect(runStatus(db, done).findings.map(({ findingId }) => findingId)).toEqual([kept.findingId])
    expect(withdrawnFindings(db, done)).toEqual([expect.objectContaining({
      findingId: noise.findingId, track: noise.findingId, rule: 'noise', status: 'new', decision: 'dismissed', reason: 'Intended.', dismissalKind: 'decided',
    })])
  })

  it('records a late decision on a finished run under its track', () => {
    const first = start()
    const saved = addFinding(db, repo, first.id, input())
    reportDone(first)
    finish(first)
    recordDecision(db, getRun(db, repo, first.id)!, [saved.findingId], 'dismissed', undefined, 'not-worth-it')
    expect(findingStats(db, repo).byRule).toEqual([{ rule: 'retry', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0, dismissedByKind: kinds({ 'not-worth-it': 1 }) }])
  })
})

describe('typed dismissals', () => {
  it('needs a kind, and a path:line in a contradicted reason', () => {
    const run = start()
    const saved = addFinding(db, repo, run.id, input())
    reportDone(run)
    expect(() => recordDecision(db, run, [saved.findingId], 'dismissed', 'Intended.')).toThrow('finding dismiss needs --kind: one of contradicted, decided, not-worth-it')
    expect(() => recordDecision(db, run, [saved.findingId], 'dismissed', 'Intended.', 'wontfix')).toThrow('unknown --kind wontfix: use one of contradicted, decided, not-worth-it')
    expect(() => recordDecision(db, run, [saved.findingId], 'dismissed', 'The caller retries once.', 'contradicted')).toThrow(/cites the code that handles it as path:line/)
    expect(() => recordDecision(db, run, [saved.findingId], 'dismissed', undefined, 'decided')).toThrow(/where it was decided/)
    expect(() => recordDecision(db, run, [saved.findingId], 'filed', undefined, 'decided')).toThrow('--kind is only for finding dismiss')
    expect(db.prepare("SELECT COUNT(*) AS n FROM finding_status WHERE kind = 'decision'").get()).toEqual({ n: 0 })
    recordDecision(db, run, [saved.findingId], 'dismissed', 'Retried once in src/a.ts:12.', 'contradicted')
    expect(runStatus(db, run).findings).toMatchObject([{ decision: 'dismissed', dismissalKind: 'contradicted', reason: 'Retried once in src/a.ts:12.' }])
  })

  it.each([
    ['src/a.ts:12', true], ['see `lib/x.py:3-9`', true], ['(a.ts:1)', true], ['./Makefile:4', true],
    ['Makefile:4', false], ['at 10:30', false], ['https://example.com:8080/a', false], ['src/a.ts', false], ['src/a.ts:0', false],
  ])('reads %j as citing a location: %s', (reason, cited) => {
    expect(citesLocation(reason)).toBe(cited)
  })

  it('counts dismissals by kind per rule and model, by the latest decision', () => {
    const run = start()
    const a = addFinding(db, repo, run.id, input())
    const b = addFinding(db, repo, run.id, input({ quote: 'task.load()' }))
    const c = addFinding(db, repo, run.id, input({ rule: 'naming', quote: 'let x' }))
    reportDone(run)
    recordDecision(db, run, [a.findingId], 'dismissed', 'Handled in src/retry.ts:40.', 'contradicted')
    recordDecision(db, run, [b.findingId], 'dismissed', undefined, 'not-worth-it')
    recordDecision(db, run, [c.findingId], 'dismissed', 'Retried in src/a.ts:1', 'contradicted')
    // A newer decision replaces the earlier one, kind included.
    recordDecision(db, run, [c.findingId], 'dismissed', 'https://example.com/adr/7', 'decided')
    finish(run)
    const stats = findingStats(db, repo)
    expect(stats.byRule).toEqual([
      { rule: 'naming', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0, dismissedByKind: kinds({ decided: 1 }) },
      { rule: 'retry', findings: 2, filed: 0, dismissed: 2, resolved: 0, unknown: 0, dismissedByKind: kinds({ contradicted: 1, 'not-worth-it': 1 }) },
    ])
    expect(stats.byModel).toEqual([
      { model: 'unknown', findings: 3, filed: 0, dismissed: 3, resolved: 0, unknown: 0, dismissedByKind: kinds({ contradicted: 1, decided: 1, 'not-worth-it': 1 }) },
    ])
    const next = start({ head: 'h2', base: 'h1', incremental: true, previous: run.id })
    expect(baselineFindings(db, next).dismissed.map(({ findingId, dismissalKind, reason }) => [findingId, dismissalKind, reason])).toEqual([
      [a.findingId, 'contradicted', 'Handled in src/retry.ts:40.'],
      [b.findingId, 'not-worth-it', undefined],
      [c.findingId, 'decided', 'https://example.com/adr/7'],
    ])
    // A later filing clears the kind.
    recordDecision(db, getRun(db, repo, run.id)!, [b.findingId], 'filed', 'https://example.com/issues/3')
    expect(findingStats(db, repo).byRule[1]).toMatchObject({ filed: 1, dismissed: 1, dismissedByKind: kinds({ contradicted: 1 }) })
  })

  it('reads a dismissal recorded before kinds as unknown, after the upgrade', () => {
    const first = start()
    const saved = addFinding(db, repo, first.id, input())
    reportDone(first)
    recordDecision(db, first, [saved.findingId], 'dismissed', 'Intended.', 'decided')
    finish(first)
    // Schema 21 had no dismissal_kind column.
    dropDismissalKinds(db)
    db.exec('PRAGMA user_version = 21;')
    db.close()
    db = openDb(path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 22 })
    expect(db.prepare('SELECT dismissal_kind FROM finding_status WHERE kind = ?').get('decision')).toEqual({ dismissal_kind: null })
    const old = getRun(db, repo, first.id)!
    expect(runStatus(db, old).findings).toMatchObject([{ decision: 'dismissed', reason: 'Intended.', dismissalKind: 'unknown' }])
    expect(findingStats(db, repo).byRule).toEqual([
      { rule: 'retry', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0, dismissedByKind: kinds({ unknown: 1 }) },
    ])
    const next = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    expect(baselineFindings(db, next).dismissed).toEqual([expect.objectContaining({ findingId: saved.findingId, status: 'dismissed', dismissalKind: 'unknown' })])
    expect(() => db.prepare("UPDATE finding_status SET dismissal_kind = 'bogus'").run()).toThrow(/CHECK/)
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
