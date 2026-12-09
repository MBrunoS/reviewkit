import { dropDismissalKinds, dropOwnershipColumns } from '../../fixtures/state-schema'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_CONFIG } from '../../../scripts/review/config'
import { addFinding, findingsOf, type FindingInput } from '../../../scripts/review/findings'
import { acknowledgePrCode, ensureRepo, openDb, prCodeAcknowledged, targetKeyOf, targetNumber, SCHEMA_VERSION, type Db } from '../../../scripts/review/db'
import { artifactsOf, getRun, projectConfigOf, reviewRecordOf, runsOf, stagesOf, saveReviewRecord } from '../../../scripts/review/run-records'
import { claimPrCleanup, enqueueReviews, publishHeadlessReview, Refused, renewHeadlessLease, releasePrCleanup, releaseHeadlessClaim, resumeHeadlessRun, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { deletePrs, lastFinished, purgeable, purgeRepo, recordUsage, runEstimateOf, saveRunEstimate, saveUsageCollection, stageHistory, usageHistory, usageOf } from '../../../scripts/review/history'

let dir: string
let path: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-state-'))
  path = join(dir, 'state.db')
  db = openDb(path)
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const start = (over: Partial<StartRun> = {}): StartRun => ({
  repo,
  pr: 42,
  root: '/repo',
  base: 'b'.repeat(40),
  mergeBase: 'b'.repeat(40),
  head: 'h'.repeat(40),
  level: 'standard',
  incremental: false,
  previous: null,
  skip: {},
  ...over,
})

const started = (result: ReturnType<typeof startRun>) => {
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

function reportDone(run: number) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run, 'begin', stage)
    stageStep(db, run, 'done', stage)
  }
  stageStep(db, run, 'skip', 'execute', 'off')
  stageStep(db, run, 'skip', 'nearby', 'off')
  stageStep(db, run, 'begin', 'report')
  stageStep(db, run, 'done', 'report')
  stageStep(db, run, 'skip', 'handoff', 'off')
}

function finish(run: number) {
  reportDone(run)
  stageStep(db, run, 'begin', 'finish')
  return stageStep(db, run, 'done', 'finish')
}

describe('runs', () => {
  it('fills defaults missing from a stored project config', () => {
    const run = started(startRun(db, start()))
    db.prepare('UPDATE runs SET config_json = ? WHERE key = ?').run(JSON.stringify({ project: { paths: { test: ['custom-test'] } } }), run.key)
    expect(projectConfigOf(getRun(db, repo, run.id)!)).toEqual({
      ...DEFAULT_CONFIG, paths: { ...DEFAULT_CONFIG.paths, test: ['custom-test'] },
    })
  })

  it('serializes cleanup and a new run of the same PR without blocking other PRs', () => {
    expect(claimPrCleanup(db, repo, 42, true)).toBe(true)
    try {
      expect(() => startRun(db, start())).toThrow('PR #42 is being cleaned up')
      expect(claimPrCleanup(db, repo, 42, true)).toBe(false)
      expect(started(startRun(db, start({ pr: 7 }))).pr).toBe(7)
    } finally {
      releasePrCleanup(db, repo, 42)
    }
    expect(started(startRun(db, start())).pr).toBe(42)
    expect(claimPrCleanup(db, repo, 42, true)).toBe(false)
  })

  it('keeps stored reviews when upgrading a schema 10 database for cleanup claims', () => {
    const run = finish(started(startRun(db, start())).key)
    saveReviewRecord(db, run.key, { markdown: 'Trivial: typo.\n' })
    dropOwnershipColumns(db)
    db.exec('DROP TABLE run_estimates; DROP TABLE finding_status; ALTER TABLE runs DROP COLUMN findings_tracked_at; DROP TABLE evidence; DROP TABLE run_budgets; DROP TABLE usage_collections; ALTER TABLE runs DROP COLUMN config_json; DROP TABLE pr_cleanup; PRAGMA user_version = 10;')
    const upgraded = openDb(path)
    try {
      expect(reviewRecordOf(upgraded, run.key)).toEqual({ markdown: 'Trivial: typo.\n' })
      expect(claimPrCleanup(upgraded, repo, 42, true)).toBe(true)
      releasePrCleanup(upgraded, repo, 42)
    } finally {
      upgraded.close()
    }
  })

  it('numbers runs per PR and gives each its own workspace', () => {
    const a = started(startRun(db, start()))
    const b = started(startRun(db, start({ head: 'i'.repeat(40) })))
    const other = started(startRun(db, start({ pr: 7 })))
    expect([a.id, b.id, other.id]).toEqual(['42-1', '42-2', '7-1'])
    expect([a.workspace, b.workspace]).toEqual(['.review/pr-42/runs/1', '.review/pr-42/runs/2'])
    expect(runsOf(db, repo, 42).map((r) => r.id)).toEqual(['42-2', '42-1'])
  })

  it('records the stages it skips up front, with their reasons', () => {
    const run = started(startRun(db, start({ skip: { nearby: 'Quick', execute: 'Quick' } })))
    const stages = stagesOf(db, run.key)
    expect(stages.find((s) => s.stage === 'nearby')).toMatchObject({ state: 'skipped', reason: 'Quick' })
    expect(stages.find((s) => s.stage === 'plan')).toMatchObject({ state: 'pending' })
  })

  it('returns the active run for the same PR, base and head instead of starting another', () => {
    const first = started(startRun(db, start()))
    expect(startRun(db, start())).toEqual({ active: first })
  })

  it('abandons the active run when asked to replace it', () => {
    const first = started(startRun(db, start()))
    stageStep(db, first.key, 'begin', 'plan')
    const second = started(startRun(db, start(), { replace: true }))
    expect(second.id).toBe('42-2')
    expect(getRun(db, repo, first.id)?.state).toBe('abandoned')
    expect(() => stageStep(db, first.key, 'begin', 'plan')).toThrow(/replaced/)
  })

  it('keeps the original active when replacement setup fails and records the failed attempt', () => {
    const first = started(startRun(db, start()))
    expect(() => startRun(db, start(), { replace: true, install() { throw new Error('workspace unavailable') } }))
      .toThrow('workspace unavailable')
    expect(getRun(db, repo, first.id)).toMatchObject({ state: 'active' })
    expect(getRun(db, repo, first.id)?.replacedBy).toBeUndefined()
    expect(getRun(db, repo, '42-2')).toMatchObject({
      state: 'abandoned', disposition: 'setup failed', dispositionDetail: 'workspace unavailable',
    })
    expect(started(startRun(db, start(), { replace: true })).id).toBe('42-3')
  })

  it('allows independent database writes during workspace installation', () => {
    const other = openDb(path)
    try {
      const installed = started(startRun(db, start(), {
        install(run) {
          expect(getRun(other, repo, run.id)?.state).toBe('preparing')
          expect(claimPrCleanup(other, repo, run.pr, false)).toBe(false)
          expect(startRun(other, start())).toMatchObject({ active: { id: run.id, state: 'preparing' } })
          expect(started(startRun(other, start({ head: 'another-head' }))).state).toBe('active')
          expect(started(startRun(other, start({ pr: 7 }))).state).toBe('active')
        },
      }))
      expect(installed.state).toBe('active')
    } finally { other.close() }
  })

  it('protects a replacement target whose stages advance while its successor is installing', () => {
    const first = started(startRun(db, start()))
    expect(() => startRun(db, start(), {
      replace: true,
      install() { stageStep(db, first.key, 'begin', 'plan') },
    })).toThrow(/replacement target .* changed during setup/)
    expect(getRun(db, repo, first.id)).toMatchObject({ state: 'active' })
    expect(stagesOf(db, first.key)[0]).toMatchObject({ stage: 'plan', state: 'running' })
  })

  it('uses the deadline for an installer in a different PID namespace', () => {
    const install = (run: ReturnType<typeof started>) => {
      db.prepare("UPDATE runs SET setup_pid = 2147483647, setup_scope = 'foreign-namespace' WHERE key = ?").run(run.key)
      expect(startRun(db, start())).toMatchObject({ active: { id: run.id, state: 'preparing' } })
      db.prepare('UPDATE runs SET created_at = ? WHERE key = ?').run(new Date(Date.now() - 120_001).toISOString(), run.key)
      expect(started(startRun(db, start())).id).toBe('42-2')
    }
    expect(() => startRun(db, start(), { install })).toThrow(/workspace reservation .* was lost/)
    expect(getRun(db, repo, '42-1')).toMatchObject({ state: 'abandoned', disposition: 'setup failed' })
    expect(getRun(db, repo, '42-2')).toMatchObject({ state: 'active' })
  })

  it('keeps the installer error when recording the failure also fails', () => {
    const failure = new Error('original installation error')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => startRun(db, start(), {
        install() {
          vi.spyOn(db, 'exec').mockImplementationOnce(() => { throw new Error('database is busy') })
          throw failure
        },
      })).toThrow(failure)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('database is busy'))
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('starts a new run of the same head once the earlier one finished', () => {
    const first = started(startRun(db, start()))
    expect(finish(first.key).state).toBe('finished')
    expect(started(startRun(db, start())).id).toBe('42-2')
    expect(lastFinished(db, repo, 42)?.id).toBe('42-1')
  })

  it('remembers a reviewed head when its workspace and run are removed', () => {
    const candidate = { pr: 42, head: 'h'.repeat(40) }
    expect(enqueueReviews(db, repo, [candidate], [candidate])).toEqual([candidate])
    const run = started(startRun(db, start({ mode: 'headless' })))
    reportDone(run.key)
    expect(enqueueReviews(db, repo, [candidate], [candidate])).toEqual([candidate])
    publishHeadlessReview(db, run.key, () => {})
    expect(deletePrs(db, repo, run.root, [run.pr], true)).toBe(1)
    expect(enqueueReviews(db, repo, [candidate], [candidate])).toEqual([])
    expect(startRun(db, start({ mode: 'headless' }))).toEqual({ skipped: 'reviewed', head: candidate.head })
    const next = started(startRun(db, start({ mode: 'headless', head: 'new' })))
    expect(next.id).toBe('42-2')
  })

  it('claims a queued head only once across worktrees and comparison bases', () => {
    const other = openDb(path)
    try {
      const run = started(startRun(db, start({ mode: 'headless' })))
      expect(startRun(other, start({ root: '/worktree', base: 'different', mode: 'headless' })))
        .toEqual({ active: run })
    } finally { other.close() }
  })

  it('renews a live headless claim and fences off its old owner after expiry', () => {
    const first = started(startRun(db, start({ mode: 'headless' })))
    const nearExpiry = Date.now() + 10_000
    const expires = db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?')
    expires.run(nearExpiry, first.key)
    expect(renewHeadlessLease(db, first.key)).toBe(true)
    expect(getRun(db, repo, first.id)!.headlessLeaseUntil).toBeGreaterThan(nearExpiry)
    expires.run(0, first.key)
    expect(renewHeadlessLease(db, first.key)).toBe(false)
    const retry = started(startRun(db, start({ mode: 'headless' })))
    expect(retry.id).not.toBe(first.id)
    expect(getRun(db, repo, first.id)).toMatchObject({ state: 'interrupted', disposition: 'interrupted' })
    expect(() => publishHeadlessReview(db, first.key, () => { throw new Error('old run published') })).toThrow('lost its headless claim')
  })

  it('reclaims an expired headless attempt and rejects late lifecycle commands from the previous worker', () => {
    const run = started(startRun(db, start({ mode: 'headless', coordinatorSession: 'first' })))
    stageStep(db, run.key, 'begin', 'plan', undefined, { session: 'first' })
    stageStep(db, run.key, 'done', 'plan', undefined, { session: 'first' })
    stageStep(db, run.key, 'begin', 'explain', undefined, { session: 'first' })
    expect(() => resumeHeadlessRun(db, repo, run.id, 'second')).toThrow(/no interrupted/)
    db.prepare('UPDATE runs SET headless_lease_until = 0 WHERE key = ?').run(run.key)
    expect(resumeHeadlessRun(db, repo, run.id, 'second')).toMatchObject({ state: 'active', coordinatorSession: 'second' })
    expect(stagesOf(db, run.key)).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'plan', state: 'done' }),
      expect.objectContaining({ stage: 'explain', state: 'failed', reason: 'Headless coordinator lease expired' }),
    ]))
    expect(renewHeadlessLease(db, run.key, 'first')).toBe(false)
    expect(() => stageStep(db, run.key, 'begin', 'explain', undefined, { session: 'first' })).toThrow(/another coordinator/)
    expect(renewHeadlessLease(db, run.key, 'second')).toBe(true)
    stageStep(db, run.key, 'begin', 'explain', undefined, { session: 'second' })
  })

  it('preserves completed stages after a headless launcher stops and clears the label on resume', () => {
    const run = started(startRun(db, start({ mode: 'headless', coordinatorSession: 'first' })))
    stageStep(db, run.key, 'begin', 'plan', undefined, { session: 'first' })
    stageStep(db, run.key, 'done', 'plan', undefined, { session: 'first' })
    stageStep(db, run.key, 'begin', 'explain', undefined, { session: 'first' })
    releaseHeadlessClaim(db, run.key, 'first', 'interrupted', 'Headless launcher stopped by a signal')
    expect(getRun(db, repo, run.id)).toMatchObject({ state: 'interrupted', disposition: 'interrupted' })
    const resumed = resumeHeadlessRun(db, repo, run.id, 'second')
    expect(resumed).toMatchObject({ state: 'active', coordinatorSession: 'second' })
    expect(resumed.disposition).toBeUndefined()
    expect(stagesOf(db, run.key)).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'plan', state: 'done' }),
      expect.objectContaining({ stage: 'explain', state: 'failed' }),
    ]))
  })

  it('keeps the first reason when a skipped stage is skipped again', () => {
    const run = started(startRun(db, start({ skip: { nearby: 'Quick' } })))
    stageStep(db, run.key, 'skip', 'nearby', 'trivial')
    expect(stagesOf(db, run.key).find((s) => s.stage === 'nearby')).toMatchObject({ state: 'skipped', reason: 'Quick' })
  })

  it('refuses a stage step out of order, and leaves the stage as it was', () => {
    const run = started(startRun(db, start()))
    expect(() => stageStep(db, run.key, 'begin', 'audit')).toThrow(Refused)
    expect(stagesOf(db, run.key).find((s) => s.stage === 'audit')?.state).toBe('pending')
    expect(() => stageStep(db, 9999, 'begin', 'plan')).toThrow(/run was removed/)
  })
})

describe('repos', () => {

  it('keeps the same PR numbers in two repos apart', () => {
    const other = ensureRepo(db, 'example.com/o/other')
    const mine = started(startRun(db, start()))
    const theirs = started(startRun(db, start({ repo: other, root: '/other' })))
    expect([mine.id, theirs.id]).toEqual(['42-1', '42-1'])
    expect(mine.key).not.toBe(theirs.key)
    expect(getRun(db, repo, '42-1')?.root).toBe('/repo')
    expect(getRun(db, other, '42-1')?.root).toBe('/other')
    finish(mine.key)
    expect(lastFinished(db, other, 42)).toBeUndefined()
    // The same head in another repo is a different review.
    expect(startRun(db, start({ repo: other, root: '/other' }))).toEqual({ active: theirs })
  })

  it('finds a repo by its key, once created', () => {
    expect(ensureRepo(db, 'example.com/o/r')).toBe(repo)
    expect(ensureRepo(db, 'example.com/o/other')).not.toBe(repo)
    expect(db.prepare('SELECT COUNT(*) AS n FROM repos').get()).toEqual({ n: 2 })
  })

  it("keeps another repo's queue when this repo's watcher prunes its own", () => {
    const other = ensureRepo(db, 'example.com/o/other')
    const head = { pr: 5, head: 'x' }
    expect(enqueueReviews(db, other, [head], [head])).toEqual([head])
    expect(enqueueReviews(db, repo, [], [])).toEqual([])
    expect(enqueueReviews(db, other, [head], [head])).toEqual([head])
  })
})

describe('purge', () => {
  it("removes this repo's unfinished runs and keeps finished ones, with their records", () => {
    const other = ensureRepo(db, 'example.com/o/other')
    const done = started(startRun(db, start()))
    recordUsage(db, done.key, { level: 'standard', diffBytes: 1, inputTokens: 1 })
    finish(done.key)
    const open = started(startRun(db, start({ pr: 7 })))
    stageStep(db, open.key, 'begin', 'plan')
    const theirs = started(startRun(db, start({ repo: other, root: '/other' })))
    enqueueReviews(db, repo, [{ pr: 9, head: 'q' }], [{ pr: 9, head: 'q' }])

    expect(purgeable(db, repo, false)).toEqual({ unfinished: 1, finished: 0 })
    purgeRepo(db, repo, false)
    expect(runsOf(db, repo, 7)).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM stages WHERE run = ?').get(open.key)).toEqual({ n: 0 })
    expect(getRun(db, repo, done.id)?.state).toBe('finished')
    expect(usageOf(db, done.key)).toEqual({ level: 'standard', diffBytes: 1, inputTokens: 1 })
    expect(stagesOf(db, done.key).every((s) => s.state === 'done' || s.state === 'skipped')).toBe(true)
    expect(enqueueReviews(db, repo, [], [])).toEqual([])
    // Run numbers carry on past the history that stayed.
    expect(started(startRun(db, start({ head: 'n' }))).id).toBe('42-2')

    expect(purgeable(db, repo, true)).toEqual({ unfinished: 1, finished: 1 })
    purgeRepo(db, repo, true)
    expect(runsOf(db, repo, 42)).toEqual([])
    expect(usageOf(db, done.key)).toBeUndefined()
    expect(getRun(db, other, theirs.id)).toEqual(theirs)
    // Numbering survives even --history, so an old id never names a new run.
    expect(started(startRun(db, start({ head: 'o' }))).id).toBe('42-3')
  })
})

describe('findings', () => {
  const input: FindingInput = {
    category: 'Should fix',
    risk: 'M',
    path: 'src/task.ts',
    startLine: 3,
    endLine: 4,
    quote: 'task.save()',
    rule: 'Retry safety',
    evidence: 'Verify that retries do not create extra tasks.',
  }

  it('reuses the previous finding ID after a line shift and severity change on an incremental run', () => {
    const first = started(startRun(db, start()))
    const saved = addFinding(db, repo, first.id, input)
    finish(first.key)
    expect(() => addFinding(db, repo, first.id, input)).toThrow(/active run/)

    const next = started(startRun(db, start({ head: 'next', incremental: true, previous: first.id })))
    const moved = { ...input, startLine: 18, endLine: 19, category: 'Blocker' as const, risk: 'H' as const }
    expect(addFinding(db, repo, next.id, moved)).toEqual({ findingId: saved.findingId, ...moved })
    expect(addFinding(db, repo, next.id, { ...input, quote: 'other.save()' }).findingId).not.toBe(saved.findingId)
    expect(findingsOf(db, first.key)).toEqual([saved])

    const full = started(startRun(db, start({ head: 'full', previous: first.id })))
    expect(addFinding(db, repo, full.id, input).findingId).not.toBe(saved.findingId)
  })

  it('assigns fresh IDs when a moved excerpt has multiple possible predecessors', () => {
    const first = started(startRun(db, start()))
    const one = addFinding(db, repo, first.id, input)
    const two = addFinding(db, repo, first.id, { ...input, startLine: 12, endLine: 13 })
    finish(first.key)

    const next = started(startRun(db, start({ head: 'next', incremental: true, previous: first.id })))
    const ambiguous = addFinding(db, repo, next.id, { ...input, startLine: 24, endLine: 25 })
    expect([one.findingId, two.findingId]).not.toContain(ambiguous.findingId)
    expect(addFinding(db, repo, next.id, input).findingId).toBe(one.findingId)
    const distinct = { ...input, evidence: 'A second observation at the same source range.' }
    const added = addFinding(db, repo, next.id, distinct)
    expect([one.findingId, two.findingId, ambiguous.findingId]).not.toContain(added.findingId)
    expect(findingsOf(db, next.key)).toContainEqual({ findingId: added.findingId, ...distinct })
  })
})

describe('per-stage estimate history', () => {
  const config = { schema: 1 as const, version: '0', host: null, diffBytes: 1000, subagents: true,
    stages: { nearby: true, verifyFindings: true, revertCheck: true, execute: true, handoff: true },
    models: { claude: { explain: 'a', explainDeep: 'a', nearby: 'a', verify: 'a' }, codex: { explain: 'a', explainDeep: 'a', nearby: 'a', verify: 'a' } } }
  const collected = (key: number, input: number, phase: 'draft' | 'closeout' = 'closeout') => saveUsageCollection(db, key, {
    schema: 1, collectedAt: 'now', phase, gaps: [], summary: {
      pr: 42, start: 'now', sessions: { claude: 1, codex: 0 },
      rows: [{ stage: 'plan', agent: 'claude', model: 'm', calls: 1, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } }],
      total: { calls: 1, tokens: { input, cacheWrite: 0, cacheRead: 0, output: 0 } },
    },
  })

  it('keeps the newest finished full and incremental run per PR apart, and leaves out drafts and unfinished runs', () => {
    const old = finish(started(startRun(db, start({ config }))).key)
    collected(old.key, 10)
    const full = finish(started(startRun(db, start({ config, head: 'n'.repeat(40) }))).key)
    collected(full.key, 20)
    const delta = finish(started(startRun(db, start({ config, head: 'i'.repeat(40), incremental: true, previous: full.id }))).key)
    collected(delta.key, 5)
    const draft = finish(started(startRun(db, start({ config, pr: 43 }))).key)
    collected(draft.key, 99, 'draft')
    const active = started(startRun(db, start({ config, pr: 44 })))
    collected(active.key, 99)
    const history = stageHistory(db, repo)
    expect(history.map(({ pr, incremental, rows }) => [pr, incremental, rows[0].tokens.input])).toEqual([[42, true, 5], [42, false, 20]])
    expect(history[1]).toMatchObject({ level: 'standard', diffBytes: 1000, explainInline: false, done: expect.arrayContaining(['plan', 'report', 'finish']) })
  })

  it('stores a run estimate and deletes it with the run', () => {
    const run = started(startRun(db, start()))
    expect(runEstimateOf(db, run.key)).toBeUndefined()
    const estimate = { schema: 1, inputTokens: 1000 } as Parameters<typeof saveRunEstimate>[2]
    saveRunEstimate(db, run.key, estimate)
    saveRunEstimate(db, run.key, { ...estimate, inputTokens: 2000 })
    expect(runEstimateOf(db, run.key)).toMatchObject({ inputTokens: 2000 })
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_estimates').get()).toEqual({ n: 0 })
  })
})

describe('schema', () => {
  it.each([
    [13, 'DROP TABLE run_estimates; DROP TABLE finding_status; ALTER TABLE runs DROP COLUMN findings_tracked_at;'],
    [14, 'DROP TABLE run_estimates;'],
    [15, ''],
  ])('upgrades a schema %i database with a run estimates table, keeping its runs', (version, downgrade) => {
    const run = started(startRun(db, start()))
    dropOwnershipColumns(db)
    db.exec(`${downgrade} PRAGMA user_version = ${version};`)
    db.close()
    db = openDb(path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(SCHEMA_VERSION).toBe(27)
    expect(getRun(db, repo, run.id)?.key).toBe(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_estimates').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM finding_status').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT findings_tracked_at FROM runs WHERE key = ?').get(run.key)).toEqual({ findings_tracked_at: null })
    saveRunEstimate(db, run.key, { schema: 1, inputTokens: 1 } as Parameters<typeof saveRunEstimate>[2])
    expect(runEstimateOf(db, run.key)).toMatchObject({ inputTokens: 1 })
  })


  it('upgrades a schema 20 database, keeping PR run ids and workspaces, and numbers other targets below zero', () => {
    const pr = started(startRun(db, start()))
    dropDismissalKinds(db)
    db.exec('DROP TABLE targets; ALTER TABLE runs DROP COLUMN target; PRAGMA user_version = 20;')
    db.close()
    db = openDb(path)
    expect(getRun(db, repo, pr.id)).toMatchObject({ id: pr.id, target: `pr-${pr.pr}`, workspace: pr.workspace })
    expect(pr.workspace).toBe(`.review/pr-${pr.pr}/runs/${pr.seq}`)
    const key = 'commit-0123456789ab'
    expect(targetNumber(db, repo, key)).toBeUndefined()
    const n = targetNumber(db, repo, key, true)!
    expect(n).toBeLessThan(0)
    expect(targetNumber(db, repo, key, true)).toBe(n)
    expect(targetKeyOf(db, repo, n)).toBe(key)
    const commit = started(startRun(db, start({ pr: n, target: key })))
    expect(commit).toMatchObject({ id: `${key}-1`, target: key, workspace: `.review/${key}/runs/1` })
    expect(runsOf(db, repo, n).map((run) => run.id)).toEqual([`${key}-1`])
  })

  it('upgrades a schema 26 database with the PR code acknowledgement, unset for every repository (#185)', () => {
    const other = ensureRepo(db, 'example.com/o/other')
    acknowledgePrCode(db, other)
    db.exec('ALTER TABLE repos DROP COLUMN pr_code_acknowledged_at; PRAGMA user_version = 26;')
    db.close()
    db = openDb(path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect([prCodeAcknowledged(db, repo), prCodeAcknowledged(db, other)]).toEqual([false, false])
    // Once per repository, and only for that one; a second yes keeps the first time.
    acknowledgePrCode(db, repo)
    const at = db.prepare('SELECT pr_code_acknowledged_at AS at FROM repos WHERE id = ?').get(repo)
    acknowledgePrCode(db, repo)
    expect(db.prepare('SELECT pr_code_acknowledged_at AS at FROM repos WHERE id = ?').get(repo)).toEqual(at)
    expect([prCodeAcknowledged(db, repo), prCodeAcknowledged(db, other)]).toEqual([true, false])
  })

  it('refuses databases from before the supported per-user schema', () => {
    db.exec('PRAGMA user_version = 7')
    db.close()
    expect(() => openDb(path)).toThrow(/has schema 7.*compatible ReviewKit/)
    db = openDb(join(dir, 'fresh.db'))
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
  })

  it('upgrades a schema 12 database, keeping its usage records, and adds the evidence and budget tables', () => {
    const run = finish(started(startRun(db, start())).key)
    db.prepare("INSERT INTO usage_collections (run, record) VALUES (?, '{}')").run(run.key)
    dropOwnershipColumns(db)
    db.exec('DROP TABLE run_estimates; DROP TABLE finding_status; ALTER TABLE runs DROP COLUMN findings_tracked_at; DROP TABLE evidence; DROP TABLE run_budgets; PRAGMA user_version = 12;')
    db.close()
    db = openDb(path)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_collections').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM evidence').get()).toEqual({ n: 0 })
    db.prepare("INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, 10, 'finish', 12, 'now')").run(run.key)
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_budgets').get()).toEqual({ n: 0 })
  })

    it('deletes a run with its child rows', () => {
    const run = started(startRun(db, start()))
    stageStep(db, run.key, 'begin', 'plan')
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM stages WHERE run = ?').get(run.key)).toEqual({ n: 0 })
  })
})

describe('two sessions on one database', () => {
  it("can't both start a run for the same PR and head", () => {
    const other = openDb(path)
    try {
      const mine = startRun(db, start())
      const theirs = startRun(other, start())
      expect('started' in mine).toBe(true)
      expect(theirs).toEqual({ active: started(mine) })
      expect(runsOf(db, repo, 42)).toHaveLength(1)
    } finally {
      other.close()
    }
  })

  it('see each other’s stage steps, so neither overwrites the other', () => {
    const other = openDb(path)
    try {
      const run = started(startRun(db, start()))
      stageStep(db, run.key, 'begin', 'explain')
      expect(() => stageStep(other, run.key, 'begin', 'explain')).toThrow(/already running/)
      stageStep(other, run.key, 'begin', 'plan')
      expect(stagesOf(db, run.key).filter((s) => s.state === 'running').map((s) => s.stage)).toEqual(['plan', 'explain'])
    } finally {
      other.close()
    }
  })
})

describe('usage and deletion', () => {
  it('compares against the newest finished review of each other PR in this repo', () => {
    const older = started(startRun(db, start({ pr: 1 })))
    recordUsage(db, older.key, { level: 'standard', diffBytes: 100, inputTokens: 1000 })
    finish(older.key)
    const newer = started(startRun(db, start({ pr: 1, head: 'i'.repeat(40) })))
    recordUsage(db, newer.key, { level: 'standard', diffBytes: 200, inputTokens: 2000 })
    finish(newer.key)
    const unfinished = started(startRun(db, start({ pr: 2 })))
    recordUsage(db, unfinished.key, { level: 'deep', diffBytes: 5, inputTokens: 5 })
    const own = started(startRun(db, start({ pr: 3 })))
    recordUsage(db, own.key, { level: 'quick', diffBytes: 5, inputTokens: 5 })
    finish(own.key)
    const other = ensureRepo(db, 'example.com/o/other')
    const elsewhere = started(startRun(db, start({ repo: other, pr: 4 })))
    recordUsage(db, elsewhere.key, { level: 'deep', diffBytes: 9, inputTokens: 9 })
    finish(elsewhere.key)
    expect(usageHistory(db, repo, 3)).toEqual([{ level: 'standard', diffBytes: 200, inputTokens: 2000 }])
  })

  it('deletes a PR with its stages and usage', () => {
    const run = started(startRun(db, start()))
    stageStep(db, run.key, 'begin', 'plan')
    recordUsage(db, run.key, { level: 'standard', diffBytes: 1, inputTokens: 1 })
    started(startRun(db, start({ pr: 7 })))
    expect(deletePrs(db, repo, '/repo', [42], true)).toBe(1)
    expect(runsOf(db, repo, 42)).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM stages WHERE run = ?').get(run.key)).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage').get()).toEqual({ n: 0 })
    expect(runsOf(db, repo, 7)).toHaveLength(1)
  })
})

describe('two processes racing to start a run', () => {
  it('start exactly one run between them', async () => {
    const { spawn } = await import('node:child_process')
    const review = join(__dirname, '..', '..', '..', 'scripts', 'review')
    const script = `
      import { openDb } from ${JSON.stringify(join(review, 'db.ts'))}
      import { startRun } from ${JSON.stringify(join(review, 'run-lifecycle.ts'))}
      const db = openDb(${JSON.stringify(path)})
      const r = startRun(db, { repo: ${repo}, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
      console.log('started' in r ? 'started ' + r.started.id : 'active ' + r.active.id)`
    const race = () =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'inherit'] })
        let out = ''
        child.stdout.on('data', (d) => (out += d))
        child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`exit ${code}`))))
      })
    const results = (await Promise.all([race(), race(), race()])).sort()
    expect(results).toEqual(['active 42-1', 'active 42-1', 'started 42-1'])
    expect(runsOf(db, repo, 42)).toHaveLength(1)
  }, 30000)
})

describe('inline reasons (#86)', () => {
  it('stores why a subagent stage ran inline on its done step, and clears it when the stage moves again', () => {
    const run = started(startRun(db, start()))
    const reasonOf = () => stagesOf(db, run.key).find((row) => row.stage === 'explain')!.inlineReason
    stageStep(db, run.key, 'begin', 'explain')
    expect(reasonOf()).toBeNull()
    stageStep(db, run.key, 'done', 'explain', undefined, { inlineReason: 'codex exec cannot spawn agents' })
    expect(reasonOf()).toBe('codex exec cannot spawn agents')
    stageStep(db, run.key, 'begin', 'plan')
    stageStep(db, run.key, 'done', 'plan')
    expect(stagesOf(db, run.key).find((row) => row.stage === 'plan')!.inlineReason).toBeNull()
    expect(reasonOf()).toBe('codex exec cannot spawn agents')
  })
})
