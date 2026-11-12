import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, findingsOf, type FindingInput } from '../../../scripts/review/findings'
import {
  artifactsOf,
  deletePrs,
  enqueueReviews,
  getRun,
  lastFinished,
  openDb,
  publishHeadlessReview,
  recordUsage,
  Refused,
  renewHeadlessLease,
  runsOf,
  stagesOf,
  stageStep,
  startRun,
  usageHistory,
  usageOf,
  type Db,
  type StartRun,
} from '../../../scripts/review/state'

let dir: string
let path: string
let db: Db
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-state-'))
  path = join(dir, 'state.db')
  db = openDb(path)
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const start = (over: Partial<StartRun> = {}): StartRun => ({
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

function reportDone(id: string) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, id, 'begin', stage)
    stageStep(db, id, 'done', stage)
  }
  stageStep(db, id, 'skip', 'execute', 'off')
  stageStep(db, id, 'skip', 'nearby', 'off')
  for (const stage of ['report'] as const) {
    stageStep(db, id, 'begin', stage)
    stageStep(db, id, 'done', stage)
  }
  stageStep(db, id, 'skip', 'handoff', 'off')
}

function finish(id: string) {
  reportDone(id)
  stageStep(db, id, 'begin', 'finish')
  return stageStep(db, id, 'done', 'finish')
}

describe('runs', () => {
  it('numbers runs per PR and gives each its own workspace', () => {
    const a = started(startRun(db, start()))
    const b = started(startRun(db, start({ head: 'i'.repeat(40) })))
    const other = started(startRun(db, start({ pr: 7 })))
    expect([a.id, b.id, other.id]).toEqual(['42-1', '42-2', '7-1'])
    expect([a.workspace, b.workspace]).toEqual(['.review/pr-42/runs/1', '.review/pr-42/runs/2'])
    expect(runsOf(db, 42).map((r) => r.id)).toEqual(['42-2', '42-1'])
  })

  it('records the stages it skips up front, with their reasons', () => {
    const run = started(startRun(db, start({ skip: { nearby: 'Quick', execute: 'Quick' } })))
    const stages = stagesOf(db, run.id)
    expect(stages.find((s) => s.stage === 'nearby')).toMatchObject({ state: 'skipped', reason: 'Quick' })
    expect(stages.find((s) => s.stage === 'plan')).toMatchObject({ state: 'pending' })
  })

  it('returns the active run for the same PR, base and head instead of starting another', () => {
    const first = started(startRun(db, start()))
    expect(startRun(db, start())).toEqual({ active: first })
  })

  it('abandons the active run when asked to replace it', () => {
    const first = started(startRun(db, start()))
    const second = started(startRun(db, start(), { replace: true }))
    expect(second.id).toBe('42-2')
    expect(getRun(db, first.id)?.state).toBe('abandoned')
    expect(() => stageStep(db, first.id, 'begin', 'plan')).toThrow(/replaced/)
  })

  it('starts a new run of the same head once the earlier one finished', () => {
    const first = started(startRun(db, start()))
    expect(finish(first.id).state).toBe('finished')
    expect(started(startRun(db, start())).id).toBe('42-2')
    expect(lastFinished(db, 42)?.id).toBe('42-1')
  })

  it('remembers a reviewed head when its workspace and run are removed', () => {
    const candidate = { pr: 42, head: 'h'.repeat(40) }
    expect(enqueueReviews(db, [candidate], [candidate])).toEqual([candidate])
    const run = started(startRun(db, start({ mode: 'headless' })))
    reportDone(run.id)
    expect(enqueueReviews(db, [candidate], [candidate])).toEqual([candidate])
    publishHeadlessReview(db, run.id, () => {})
    expect(deletePrs(db, run.root, [run.pr])).toBe(1)
    expect(enqueueReviews(db, [candidate], [candidate])).toEqual([])
    expect(startRun(db, start({ mode: 'headless' }), { skipReviewed: true })).toEqual({ skipped: 'reviewed' })
    const next = started(startRun(db, start({ mode: 'headless', head: 'new' })))
    expect(next.id).toBe('42-2')
  })

  it('claims a queued head only once across worktrees and comparison bases', () => {
    const other = openDb(path)
    try {
      const run = started(startRun(db, start({ mode: 'headless' }), { skipReviewed: true }))
      expect(startRun(other, start({ root: '/worktree', base: 'different', mode: 'headless' }), { skipReviewed: true }))
        .toEqual({ active: run, reviewed: false })
    } finally { other.close() }
  })

  it('renews a live headless claim and fences off its old owner after expiry', () => {
    const first = started(startRun(db, start({ mode: 'headless' })))
    const nearExpiry = Date.now() + 10_000
    const expires = db.prepare('UPDATE runs SET headless_lease_until = ? WHERE id = ?')
    expires.run(nearExpiry, first.id)
    expect(renewHeadlessLease(db, first.id)).toBe(true)
    expect(getRun(db, first.id)!.headlessLeaseUntil).toBeGreaterThan(nearExpiry)
    expires.run(0, first.id)
    expect(renewHeadlessLease(db, first.id)).toBe(false)
    const retry = started(startRun(db, start({ mode: 'headless' })))
    expect(retry.id).not.toBe(first.id)
    expect(getRun(db, first.id)?.state).toBe('abandoned')
    expect(() => publishHeadlessReview(db, first.id, () => { throw new Error('old run published') })).toThrow('lost its headless claim')
  })

  it('backfills receipts for completed legacy reports and skips unfinished and abandoned runs', () => {
    const complete = started(startRun(db, start({ pr: 1 })))
    finish(complete.id)
    const unfinished = started(startRun(db, start({ pr: 2 })))
    const abandoned = started(startRun(db, start({ pr: 3 })))
    reportDone(abandoned.id)
    startRun(db, start({ pr: 3 }), { replace: true })
    db.exec(`
      ALTER TABLE runs DROP COLUMN headless_lease_until;
      DROP TABLE review_queue;
      DROP TABLE run_sequences;
      DROP INDEX runs_pr_head;
      ALTER TABLE runs DROP COLUMN mode;
      PRAGMA user_version = 4;
    `)
    db.close()
    db = openDb(path)
    const heads = [complete, unfinished, abandoned].map(({ pr, head }) => ({ pr, head }))
    expect(enqueueReviews(db, heads, heads)).toEqual(heads.slice(1))
  })

  it('keeps the first reason when a skipped stage is skipped again', () => {
    const run = started(startRun(db, start({ skip: { nearby: 'Quick' } })))
    stageStep(db, run.id, 'skip', 'nearby', 'trivial')
    expect(stagesOf(db, run.id).find((s) => s.stage === 'nearby')).toMatchObject({ state: 'skipped', reason: 'Quick' })
  })

  it('refuses a stage step out of order, and leaves the stage as it was', () => {
    const run = started(startRun(db, start()))
    expect(() => stageStep(db, run.id, 'begin', 'audit')).toThrow(Refused)
    expect(stagesOf(db, run.id).find((s) => s.stage === 'audit')?.state).toBe('pending')
    expect(() => stageStep(db, '42-9', 'begin', 'plan')).toThrow(/no run 42-9/)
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
    const saved = addFinding(db, first.id, input)
    finish(first.id)
    expect(() => addFinding(db, first.id, input)).toThrow(/active run/)

    const next = started(startRun(db, start({ head: 'next', incremental: true, previous: first.id })))
    const moved = { ...input, startLine: 18, endLine: 19, category: 'Blocker' as const, risk: 'H' as const }
    expect(addFinding(db, next.id, moved)).toEqual({ findingId: saved.findingId, ...moved })
    expect(addFinding(db, next.id, { ...input, quote: 'other.save()' }).findingId).not.toBe(saved.findingId)
    expect(findingsOf(db, first.id)).toEqual([saved])

    const full = started(startRun(db, start({ head: 'full', previous: first.id })))
    expect(addFinding(db, full.id, input).findingId).not.toBe(saved.findingId)
  })

  it('assigns fresh IDs when a moved excerpt has multiple possible predecessors', () => {
    const first = started(startRun(db, start()))
    const one = addFinding(db, first.id, input)
    const two = addFinding(db, first.id, { ...input, startLine: 12, endLine: 13 })
    finish(first.id)

    const next = started(startRun(db, start({ head: 'next', incremental: true, previous: first.id })))
    const ambiguous = addFinding(db, next.id, { ...input, startLine: 24, endLine: 25 })
    expect([one.findingId, two.findingId]).not.toContain(ambiguous.findingId)
    expect(addFinding(db, next.id, input).findingId).toBe(one.findingId)
    const distinct = { ...input, evidence: 'A second observation at the same source range.' }
    const added = addFinding(db, next.id, distinct)
    expect([one.findingId, two.findingId, ambiguous.findingId]).not.toContain(added.findingId)
    expect(findingsOf(db, next.id)).toContainEqual({ findingId: added.findingId, ...distinct })
  })

  it('preserves v1 runs, stages, artifacts and usage after migration and reopen', () => {
    const before = started(startRun(db, start()))
    stageStep(db, before.id, 'begin', 'plan')
    db.exec('DROP TABLE findings; DROP TABLE review_queue; DROP TABLE run_sequences; DROP INDEX runs_pr_head; ALTER TABLE runs DROP COLUMN headless_lease_until; ALTER TABLE runs DROP COLUMN mode; ALTER TABLE runs DROP COLUMN scope_json; ALTER TABLE stages DROP COLUMN model; PRAGMA user_version = 1')
    const artifact = { path: 'meta.json', sha256: 'a'.repeat(64) }
    db.prepare('INSERT INTO artifacts (run, path, sha256) VALUES (?, ?, ?)').run(before.id, artifact.path, artifact.sha256)
    const usage = { level: 'standard' as const, diffBytes: 321, inputTokens: 654 }
    recordUsage(db, before.id, usage)
    db.close()

    db = openDb(path)
    const saved = addFinding(db, before.id, input)
    db.close()

    db = openDb(path)
    expect(getRun(db, before.id)).toEqual(before)
    expect(stagesOf(db, before.id)[0]).toMatchObject({ stage: 'plan', state: 'running' })
    expect(artifactsOf(db, before.id)).toEqual([artifact])
    expect(usageOf(db, before.id)).toEqual(usage)
    expect(findingsOf(db, before.id)).toEqual([{ ...input, findingId: saved.findingId }])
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
      expect(runsOf(db, 42)).toHaveLength(1)
    } finally {
      other.close()
    }
  })

  it('see each other’s stage steps, so neither overwrites the other', () => {
    const other = openDb(path)
    try {
      const run = started(startRun(db, start()))
      stageStep(db, run.id, 'begin', 'explain')
      expect(() => stageStep(other, run.id, 'begin', 'explain')).toThrow(/already running/)
      stageStep(other, run.id, 'begin', 'plan')
      expect(stagesOf(db, run.id).filter((s) => s.state === 'running').map((s) => s.stage)).toEqual(['plan', 'explain'])
    } finally {
      other.close()
    }
  })
})

describe('usage and deletion', () => {
  it('compares against the newest finished review of each other PR', () => {
    const older = started(startRun(db, start({ pr: 1 })))
    recordUsage(db, older.id, { level: 'standard', diffBytes: 100, inputTokens: 1000 })
    finish(older.id)
    const newer = started(startRun(db, start({ pr: 1, head: 'i'.repeat(40) })))
    recordUsage(db, newer.id, { level: 'standard', diffBytes: 200, inputTokens: 2000 })
    finish(newer.id)
    const unfinished = started(startRun(db, start({ pr: 2 })))
    recordUsage(db, unfinished.id, { level: 'deep', diffBytes: 5, inputTokens: 5 })
    const own = started(startRun(db, start({ pr: 3 })))
    recordUsage(db, own.id, { level: 'quick', diffBytes: 5, inputTokens: 5 })
    finish(own.id)
    expect(usageHistory(db, 3)).toEqual([{ level: 'standard', diffBytes: 200, inputTokens: 2000 }])
  })

  it('deletes a PR with its stages and usage', () => {
    const run = started(startRun(db, start()))
    stageStep(db, run.id, 'begin', 'plan')
    recordUsage(db, run.id, { level: 'standard', diffBytes: 1, inputTokens: 1 })
    started(startRun(db, start({ pr: 7 })))
    expect(deletePrs(db, '/repo', [42])).toBe(1)
    expect(runsOf(db, 42)).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM stages WHERE run = ?').get(run.id)).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage').get()).toEqual({ n: 0 })
    expect(runsOf(db, 7)).toHaveLength(1)
  })
})

describe('two processes racing to start a run', () => {
  it('start exactly one run between them', async () => {
    const { spawn } = await import('node:child_process')
    const state = join(__dirname, '..', '..', '..', 'scripts', 'review', 'state.ts')
    const script = `
      import { openDb, startRun } from ${JSON.stringify(state)}
      const db = openDb(${JSON.stringify(path)})
      const r = startRun(db, { pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {} })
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
    expect(runsOf(db, 42)).toHaveLength(1)
  }, 30000)
})

