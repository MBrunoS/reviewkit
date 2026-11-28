import { dropDismissalKinds, dropOwnershipColumns } from '../../fixtures/state-schema'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { baselineFindings, citesLocation, findingStats, nonFindingSuggestions, recordDecision, recordLifecycle, reopenFindings, resolveFindingIds, resolvedFindings, resolvedSection, runStatus, targetFindings, withdrawnFindings } from '../../../scripts/review/lifecycle'
import { nonFindingEntries } from '../../../scripts/review/settled'
import { actionsOf } from '../../../scripts/review/actions'
import { ensureRepo, openDb, SCHEMA_VERSION, targetNumber, type Db } from '../../../scripts/review/db'
import { getRun, saveReviewRecord, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'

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
  it('leaves an unconfirmed headless draft out of the ledger, so a finding it missed stays open (#158)', () => {
    const confirmed = start()
    const raised = addFinding(db, repo, confirmed.id, input())
    reportDone(confirmed)
    finish(confirmed)

    // A headless draft at a new head misses the finding and is finished with no one confirming it.
    const draft = start({ head: 'h2', base: 'h1', incremental: true, previous: confirmed.id, mode: 'headless' })
    db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE key = ?').run(draft.key)
    reportDone(draft)
    saveReviewRecord(db, draft.key, { markdown: '', review: { phase: 'final', mode: 'headless', findings: [] } } as never)
    finish(draft)
    expect(runStatus(db, getRun(db, repo, draft.id)!).resolved).toEqual([expect.objectContaining({ findingId: raised.findingId })])

    const next = start({ head: 'h3', base: 'h1', incremental: true, previous: confirmed.id })
    expect(baselineFindings(db, next).open).toEqual([expect.objectContaining({ findingId: raised.findingId, status: 'new', run: confirmed.id })])
    expect(resolvedFindings(db, next).since).toEqual({ id: confirmed.id, head: 'h1' })
    expect(findingStats(db, repo).byRule).toEqual([expect.objectContaining({ rule: 'retry', findings: 1, resolved: 0 })])

    // Once a person confirms the same draft, it counts.
    saveReviewRecord(db, draft.key, { markdown: '', review: { phase: 'final', mode: 'interactive', confirmedBy: 'test', findings: [] } } as never)
    expect(baselineFindings(db, next).open).toEqual([])
  })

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
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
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

describe('suggested non-findings', () => {
  /** A finished run of `pr` whose one finding was dismissed (or filed, without a kind). */
  const decide = (pr: number, kind: string | undefined, reason?: string, over: Partial<FindingInput> = {}, run: Partial<StartRun> = {}) => {
    const r = start({ pr, ...run })
    const saved = addFinding(db, repo, r.id, input(over))
    reportDone(r)
    recordDecision(db, r, [saved.findingId], kind ? 'dismissed' : 'filed', reason, kind)
    finish(r)
    return { run: getRun(db, repo, r.id)!, findingId: saved.findingId }
  }

  it('suggests an entry for a point dismissed as contradicted on two PRs, ready to paste', () => {
    const a = decide(42, 'contradicted', 'Retried in  src/retry.ts:40.')
    const b = decide(43, 'contradicted', 'Retried in src/retry.ts:40.', { path: 'src/other.ts', startLine: 9, endLine: 9 })
    const [suggestion, ...rest] = nonFindingSuggestions(db, repo)
    expect(rest).toEqual([])
    expect(suggestion).toEqual({
      repository: 'example.com/o/r', rule: 'retry', quote: 'task.save()', evidence: null, paths: ['src/other.ts', 'src/task.ts'],
      heading: 'retry: `task.save()`',
      entry: '## retry: `task.save()`\nDismissed as not a problem on PRs #42 and #43 (src/other.ts, src/task.ts):\n- #42 (contradicted): Retried in src/retry.ts:40.\n- #43 (contradicted): Retried in src/retry.ts:40.',
      dismissals: [
        { pr: 42, run: a.run.id, findingId: a.findingId, path: 'src/task.ts', kind: 'contradicted', reason: 'Retried in src/retry.ts:40.' },
        { pr: 43, run: b.run.id, findingId: b.findingId, path: 'src/other.ts', kind: 'contradicted', reason: 'Retried in src/retry.ts:40.' },
      ],
    })
    expect(nonFindingEntries(suggestion.entry)).toEqual({ entries: [{ heading: suggestion.heading, body: expect.stringContaining('#42') }], errors: [] })
    // The project's file already has it.
    expect(nonFindingSuggestions(db, repo, { headings: [' retry:  `task.save()`'] })).toEqual([])
    expect(nonFindingSuggestions(db, { repo, pr: 42 })).toEqual([])
  })

  it('groups a quote with whitespace changes, and mixes contradicted and decided', () => {
    decide(42, 'decided', 'https://example.com/adr/7', { quote: 'task.save(\n  x)' })
    decide(43, 'contradicted', 'See src/a.ts:3', { quote: 'task.save( x)' })
    expect(nonFindingSuggestions(db, repo)).toMatchObject([{
      quote: 'task.save( x)', dismissals: [{ pr: 42, kind: 'decided' }, { pr: 43, kind: 'contradicted' }],
    }])
  })

  it('counts several runs of one PR once, and never not-worth-it or untyped dismissals', () => {
    decide(42, 'contradicted', 'See src/a.ts:3')
    decide(42, 'contradicted', 'See src/a.ts:3', {}, { head: 'h2' })
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    decide(43, 'not-worth-it')
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    const old = decide(44, 'decided', 'Team call.')
    db.prepare('UPDATE finding_status SET dismissal_kind = NULL WHERE run = ?').run(old.run.key)
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    decide(45, 'decided', 'Team call.')
    expect(nonFindingSuggestions(db, repo)).toMatchObject([{ dismissals: [{ pr: 42 }, { pr: 45 }] }])
  })

  it('drops a dismissal a later decision in the same PR replaced', () => {
    const a = decide(42, 'contradicted', 'See src/a.ts:3')
    decide(43, 'decided', 'Team call.')
    expect(nonFindingSuggestions(db, repo)).toHaveLength(1)
    recordDecision(db, a.run, [a.findingId], 'filed', 'https://example.com/issues/1')
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    // A later run of the PR that files it again, under the same track.
    recordDecision(db, a.run, [a.findingId], 'dismissed', 'See src/a.ts:3', 'contradicted')
    expect(nonFindingSuggestions(db, repo)).toHaveLength(1)
    const next = start({ pr: 42, head: 'h2', base: 'h1', incremental: true, previous: a.run.id })
    const again = addFinding(db, repo, next.id, input())
    reportDone(next)
    recordDecision(db, next, [again.findingId], 'filed')
    finish(next)
    expect(nonFindingSuggestions(db, repo)).toEqual([])
  })

  it('leaves out the scope finding, and counts a run not yet finished only when asked', () => {
    for (const pr of [42, 43]) {
      const r = decide(pr, 'decided', 'Planned.')
      db.prepare("UPDATE finding_status SET rule = 'scope:expected-paths', path = NULL, quote = NULL, evidence = 'Changed outside: a.ts' WHERE run = ?").run(r.run.key)
    }
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    decide(42, 'decided', 'Planned.', { rule: 'naming', quote: 'let x' })
    const pending = start({ pr: 44 })
    const saved = addFinding(db, repo, pending.id, input({ rule: 'naming', quote: 'let x' }))
    reportDone(pending)
    recordDecision(db, pending, [saved.findingId], 'dismissed', 'Planned.', 'decided')
    expect(nonFindingSuggestions(db, repo)).toEqual([])
    expect(nonFindingSuggestions(db, repo, { pending })).toMatchObject([{ rule: 'naming', dismissals: [{ pr: 42 }, { pr: 44, findingId: saved.findingId }] }])
  })

  it('makes a one-line heading from a long or awkward quote that still parses', () => {
    for (const pr of [42, 43]) {
      decide(pr, 'decided', 'Team call.', { quote: `a${'b'.repeat(80)}` })
      decide(pr, 'decided', 'Team call.', { rule: 'naming', quote: 'let `x` = 1 #' })
    }
    const suggestions = nonFindingSuggestions(db, repo)
    expect(suggestions.map(({ heading }) => heading)).toEqual(['naming: let `x` = 1', `retry: \`a${'b'.repeat(58)}…\``])
    for (const { heading, entry } of suggestions) {
      expect(nonFindingEntries(entry)).toEqual({ entries: [{ heading, body: expect.any(String) }], errors: [] })
    }
  })

  it('numbers suggestions whose cut quotes would share a heading', () => {
    for (const pr of [42, 43]) {
      decide(pr, 'decided', 'Team call.', { quote: `${'a'.repeat(70)}1` })
      decide(pr, 'decided', 'Team call.', { quote: `${'a'.repeat(70)}2` })
    }
    const headings = nonFindingSuggestions(db, repo).map(({ heading }) => heading)
    const base = `retry: \`${'a'.repeat(59)}…\``
    expect(headings).toEqual([base, `${base} (2)`])
    expect(nonFindingEntries(nonFindingSuggestions(db, repo).map(({ entry }) => entry).join('\n\n')).errors).toEqual([])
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

describe('one review per target', () => {
  it('merges the runs of a PR: each finding once, with the runs that raised it, resolved ones kept', () => {
    const first = start()
    const kept = addFinding(db, repo, first.id, input())
    const fixed = addFinding(db, repo, first.id, input({ rule: 'tests', quote: 'it.skip(' }))
    const rejected = addFinding(db, repo, first.id, input({ rule: 'naming', quote: 'let x' }))
    reportDone(first)
    recordDecision(db, first, [kept.findingId], 'filed', 'https://example.com/issues/1')
    recordDecision(db, first, [rejected.findingId], 'dismissed', 'Intentional short name.', 'not-worth-it')
    finish(first)
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    addFinding(db, repo, second.id, input({ startLine: 30, endLine: 31 }))
    const added = addFinding(db, repo, second.id, input({ rule: 'logging', quote: 'console.log(' }))
    reportDone(second)

    // Before finish, the posted review already knows what this run resolves.
    const preview = resolvedFindings(db, second)
    expect(preview).toEqual({
      since: { id: first.id, head: 'h1' },
      findings: [expect.objectContaining({ findingId: fixed.findingId, track: fixed.findingId, rule: 'tests', raisedBy: { id: first.id, head: 'h1' } })],
    })
    const section = resolvedSection(db, second)
    expect(section).toBe([
      '', `## Resolved since run ${first.id}`, '', 'An earlier finding this run no longer raises:', '',
      `- tests at \`src/task.ts:3\`, raised in run ${first.id}`, '',
    ].join('\n'))
    finish(second)
    const done = getRun(db, repo, second.id)!
    expect(runStatus(db, done).resolved.map(({ findingId }) => findingId)).toEqual([fixed.findingId])
    expect(resolvedFindings(db, done)).toEqual(preview)
    expect(resolvedSection(db, done)).toBe(section)
    expect(resolvedSection(db, getRun(db, repo, first.id)!)).toBe('')

    const view = targetFindings(db, repo, 42)
    expect(view.target).toBe('pr-42')
    expect(view.runs).toEqual([
      expect.objectContaining({ id: first.id, head: 'h1', seq: 1, state: 'finished', findings: 3, tracked: true, incremental: false }),
      expect.objectContaining({ id: second.id, head: 'h2', seq: 2, state: 'finished', findings: 2, tracked: true, incremental: true }),
    ])
    const one = { id: first.id, head: 'h1' }
    const two = { id: second.id, head: 'h2' }
    expect(view.findings).toEqual([
      expect.objectContaining({
        findingId: kept.findingId, startLine: 30, status: 'still there', open: true, firstRaised: one, lastRaised: two,
        decision: { status: 'filed', run: first.id, findingId: kept.findingId, reason: 'https://example.com/issues/1', by: { via: 'the CLI', at: expect.any(String) } }, decideOn: { run: second.id, findingId: kept.findingId },
      }),
      expect.objectContaining({ findingId: fixed.findingId, status: 'resolved', open: false, firstRaised: one, lastRaised: one, resolvedBy: two, decideOn: { run: first.id, findingId: fixed.findingId } }),
      expect.objectContaining({
        findingId: rejected.findingId, status: 'dismissed', open: false, lastRaised: one,
        decision: { status: 'dismissed', run: first.id, findingId: rejected.findingId, reason: 'Intentional short name.', dismissalKind: 'not-worth-it', by: { via: 'the CLI', at: expect.any(String) } },
      }),
      expect.objectContaining({ findingId: added.findingId, status: 'new', open: true, firstRaised: two, lastRaised: two }),
    ])
    expect(view.findings[0]).not.toHaveProperty('resolvedBy')

    // A decision recorded where decideOn says sets the status the next run reads.
    recordDecision(db, done, [kept.findingId], 'dismissed', undefined, 'not-worth-it')
    expect(targetFindings(db, repo, 42).findings[0]).toMatchObject({ status: 'dismissed', open: false, decision: { status: 'dismissed', run: second.id } })

    // With the earlier run's review stored, the line leads with the finding's title.
    saveReviewRecord(db, first.key, { markdown: '', review: { findings: [{ ...input({ rule: 'tests', quote: 'it.skip(' }), findingId: fixed.findingId, title: 'A *skipped* test' }] } } as never)
    expect(resolvedSection(db, done)).toContain(`- A \\*skipped\\* test (tests) at \`src/task.ts:3\`, raised in run ${first.id}\n`)
  })

  it('keeps a rule, title or path with line breaks on its one line of the resolved section', () => {
    const first = start()
    const fixed = addFinding(db, repo, first.id, input({ rule: 'tests\n\n## Approved @team #1', path: 'src/\n\n## Approved\n@team.ts', quote: 'it.skip(' }))
    reportDone(first)
    finish(first)
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    reportDone(second)
    const line = `- tests ## Approved @team #1 at \`src/ ## Approved @team.ts:3\`, raised in run ${first.id}`
    expect(resolvedSection(db, second).split('\n')).toContain(line)
    expect(resolvedSection(db, second)).not.toMatch(/^#+ Approved/m)
    saveReviewRecord(db, first.key, { markdown: '', review: { findings: [{ ...input(), findingId: fixed.findingId, title: 'A\n\n## Approved\n- *done*' }] } } as never)
    const titled = resolvedSection(db, second)
    expect(titled.split('\n')).toContain(`- A ## Approved - \\*done\\* (tests ## Approved @team #1) at \`src/ ## Approved @team.ts:3\`, raised in run ${first.id}`)
    expect(titled).not.toMatch(/^(?:#+ Approved|- \\\*done)/m)
  })

  it('stands in the newest untracked run, and names it as raising what the first tracked run took over', () => {
    const first = start()
    const kept = addFinding(db, repo, first.id, input())
    const fixed = addFinding(db, repo, first.id, input({ rule: 'tests', quote: 'it.skip(' }))
    reportDone(first)
    finish(first, false)
    expect(targetFindings(db, repo, 42)).toMatchObject({
      runs: [{ id: first.id, tracked: false }],
      findings: [
        { findingId: kept.findingId, status: 'unknown', open: true, firstRaised: { id: first.id }, lastRaised: { id: first.id }, decideOn: { run: first.id, findingId: kept.findingId } },
        { findingId: fixed.findingId, status: 'unknown' },
      ],
    })
    // A decision on the stand-in run shows, though its status stays unknown, as the next run reads it.
    recordDecision(db, getRun(db, repo, first.id)!, [fixed.findingId], 'dismissed', undefined, 'not-worth-it')
    expect(targetFindings(db, repo, 42).findings[1]).toMatchObject({
      status: 'unknown', open: true, decision: { status: 'dismissed', run: first.id, dismissalKind: 'not-worth-it' },
    })
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    addFinding(db, repo, second.id, input({ startLine: 8, endLine: 9 }))
    reportDone(second)
    finish(second)
    expect(targetFindings(db, repo, 42).findings).toEqual([
      expect.objectContaining({ findingId: kept.findingId, status: 'still there', firstRaised: { id: first.id, head: 'h1' }, lastRaised: { id: second.id, head: 'h2' } }),
      expect.objectContaining({ findingId: fixed.findingId, status: 'resolved', firstRaised: { id: first.id, head: 'h1' }, lastRaised: { id: first.id, head: 'h1' }, resolvedBy: { id: second.id, head: 'h2' } }),
    ])
    // Only a tracked run takes a decision: the untracked baseline still has the resolved finding, but a decision there would have no track and never show.
    const tracked = targetFindings(db, repo, 42).findings
    expect(tracked[0].decideOn).toEqual({ run: second.id, findingId: expect.any(String) })
    expect(tracked[1].decideOn).toBeNull()
  })

  it('has no decision target for a finding decided on and removed from its only report', () => {
    const first = start()
    const noise = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'let x' }))
    reportDone(first)
    recordDecision(db, first, [noise.findingId], 'dismissed', 'Intended.', 'decided')
    db.prepare('DELETE FROM findings WHERE run = ? AND finding_id = ?').run(first.key, noise.findingId)
    finish(first)
    expect(targetFindings(db, repo, 42).findings).toEqual([
      expect.objectContaining({ findingId: noise.findingId, rule: 'noise', status: 'dismissed', decideOn: null }),
    ])
  })

  it('keeps QA runs out, and follows a commit target by its key', () => {
    const qa = start({ head: 'h0', config: { purpose: 'testing' } as RunConfig })
    reportDone(qa)
    finish(qa)
    expect(targetFindings(db, repo, 42)).toEqual({ target: 'pr-42', pr: 42, runs: [], findings: [] })
    expect(resolvedFindings(db, getRun(db, repo, qa.id)!).findings).toEqual([])

    const key = 'commit-0123456789ab'
    const pr = targetNumber(db, repo, key, true)!
    expect(pr).toBeLessThan(0)
    const run = start({ pr, target: key })
    const saved = addFinding(db, repo, run.id, input())
    reportDone(run)
    finish(run)
    expect(targetFindings(db, repo, pr)).toMatchObject({
      target: key, pr, runs: [{ id: `${key}-1` }], findings: [{ findingId: saved.findingId, status: 'new', decideOn: { run: `${key}-1` } }],
    })
  })
})

describe('reopening a finding (#158)', () => {
  it('undoes a decision on an active run with a done report, and on a finished one, and refuses a finding with none', () => {
    const first = start()
    const saved = addFinding(db, repo, first.id, input())
    const other = addFinding(db, repo, first.id, input({ rule: 'naming', quote: 'let x' }))
    reportDone(first)
    expect(() => reopenFindings(db, first, [saved.findingId])).toThrow(/no decision on .* in run 42-1 to undo; `reviewkit finding status 42`/)
    recordDecision(db, first, [saved.findingId], 'dismissed', 'Intended.', 'decided')
    reopenFindings(db, first, [saved.findingId])
    expect(runStatus(db, first).findings.find((f) => f.findingId === saved.findingId)).toMatchObject({ decision: null })
    recordDecision(db, first, [saved.findingId, other.findingId], 'dismissed', 'Intended.', 'decided')
    finish(first)
    const done = getRun(db, repo, first.id)!
    // Finished: the next incremental run reads it as open again, and only the reopened one.
    reopenFindings(db, done, [saved.findingId], { origin: 'agent', host: 'codex' })
    const next = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    const baseline = baselineFindings(db, next)
    expect(baseline.open).toEqual([expect.objectContaining({ findingId: saved.findingId, status: 'new' })])
    expect(baseline.dismissed).toEqual([expect.objectContaining({ findingId: other.findingId })])
    expect(targetFindings(db, repo, 42).findings.find((f) => f.findingId === saved.findingId)).toMatchObject({ status: 'new', open: true })
    expect(targetFindings(db, repo, 42).findings.find((f) => f.findingId === saved.findingId)).not.toHaveProperty('decision')
    // The decision it undid stays in the log, with where each step came from.
    expect(actionsOf(db, done).map(({ kind, subject, origin, host, detail }) => [kind, subject, origin, host ?? null, detail])).toEqual([
      ['dismiss', saved.findingId, 'cli', null, { reason: 'Intended.', dismissalKind: 'decided' }],
      ['reopen', saved.findingId, 'cli', null, { was: 'dismissed', reason: 'Intended.', dismissalKind: 'decided' }],
      ['dismiss', saved.findingId, 'cli', null, { reason: 'Intended.', dismissalKind: 'decided' }],
      ['dismiss', other.findingId, 'cli', null, { reason: 'Intended.', dismissalKind: 'decided' }],
      ['reopen', saved.findingId, 'agent', 'codex', { was: 'dismissed', reason: 'Intended.', dismissalKind: 'decided' }],
    ])
  })

  it('undoes a newer decision the way an undo does: an earlier run\'s decision on the finding stands again, until it is reopened too', () => {
    const first = start()
    const raised = addFinding(db, repo, first.id, input())
    reportDone(first)
    recordDecision(db, first, [raised.findingId], 'filed', 'https://example.com/issues/1')
    finish(first)
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    const again = addFinding(db, repo, second.id, input())
    reportDone(second)
    recordDecision(db, second, [again.findingId], 'dismissed', 'Intended.', 'decided')
    finish(second)
    const decision = () => targetFindings(db, repo, 42).findings.find((f) => f.fingerprint)!.decision
    expect(decision()).toMatchObject({ status: 'dismissed', run: '42-2' })
    expect(reopenFindings(db, getRun(db, repo, second.id)!, [again.findingId])).toEqual([
      { findingId: again.findingId, stands: { status: 'filed', run: '42-1', findingId: raised.findingId, reason: 'https://example.com/issues/1' } },
    ])
    expect(decision()).toMatchObject({ status: 'filed', run: '42-1', findingId: raised.findingId })
    expect(reopenFindings(db, getRun(db, repo, first.id)!, [raised.findingId])).toEqual([{ findingId: raised.findingId }])
    expect(decision()).toBeUndefined()
    const third = start({ head: 'h3', base: 'h2', incremental: true, previous: second.id })
    expect(baselineFindings(db, third).open).toEqual([expect.objectContaining({ findingId: again.findingId, status: 'still there' })])
  })

  it('says a later run\'s decision still stands when an older run\'s is reopened', () => {
    const first = start()
    const raised = addFinding(db, repo, first.id, input())
    reportDone(first)
    recordDecision(db, first, [raised.findingId], 'filed', 'https://example.com/issues/1')
    finish(first)
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id })
    const again = addFinding(db, repo, second.id, input())
    reportDone(second)
    recordDecision(db, second, [again.findingId], 'dismissed', 'Intended.', 'decided')
    finish(second)
    expect(reopenFindings(db, getRun(db, repo, first.id)!, [raised.findingId])).toEqual([
      { findingId: raised.findingId, newer: { status: 'dismissed', run: '42-2', findingId: again.findingId, reason: 'Intended.', dismissalKind: 'decided' } },
    ])
    expect(targetFindings(db, repo, 42).findings.find((f) => f.fingerprint)!.decision).toMatchObject({ status: 'dismissed', run: '42-2' })
  })

  it('takes a unique prefix of a finding id for the whole id, and refuses one that starts two', () => {
    const known = ['3f9a1c07-aaaa', '3f9a2200-bbbb', '77aa0000-cccc']
    // Shorter than four characters, or starting no id, is left for the caller's own refusal.
    expect(resolveFindingIds(known, ['3f9a1', '77aa0000-cccc', 'zzzz', '77a'], '42-1')).toEqual(['3f9a1c07-aaaa', '77aa0000-cccc', 'zzzz', '77a'])
    expect(() => resolveFindingIds(known, ['3f9a'], '42-1')).toThrow('3f9a starts more than one finding of run 42-1: 3f9a1c07-aaaa, 3f9a2200-bbbb; give more of the id')
    const run = start()
    const saved = addFinding(db, repo, run.id, input())
    reportDone(run)
    recordDecision(db, run, [saved.findingId.slice(0, 8)], 'filed', 'https://example.com/issues/2')
    expect(runStatus(db, run).findings[0]).toMatchObject({ findingId: saved.findingId, decision: 'filed' })
    expect(reopenFindings(db, run, [saved.findingId.slice(0, 6)])).toEqual([{ findingId: saved.findingId }])
  })

  it('stops a reopened dismissal from counting toward a non-findings suggestion', () => {
    const runs = [42, 43].map((pr) => {
      const run = start({ pr })
      const f = addFinding(db, repo, run.id, input())
      reportDone(run)
      recordDecision(db, run, [f.findingId], 'dismissed', 'Handled in src/task.ts:9', 'contradicted')
      finish(run)
      return { run: getRun(db, repo, run.id)!, id: f.findingId }
    })
    expect(nonFindingSuggestions(db, repo)).toHaveLength(1)
    reopenFindings(db, runs[1].run, [runs[1].id])
    expect(nonFindingSuggestions(db, repo)).toHaveLength(0)
  })

  it('refuses a run that is cancelled, or in headless Phase A', () => {
    const run = start()
    const saved = addFinding(db, repo, run.id, input())
    reportDone(run)
    recordDecision(db, run, [saved.findingId], 'filed')
    db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 60_000, run.key)
    expect(() => reopenFindings(db, run, [saved.findingId])).toThrow(/headless Phase A cannot reopen/)
    db.prepare("UPDATE runs SET headless_lease_until = NULL, state = 'abandoned' WHERE key = ?").run(run.key)
    expect(() => reopenFindings(db, run, [saved.findingId])).toThrow(/run 42-1 is abandoned/)
  })
})
