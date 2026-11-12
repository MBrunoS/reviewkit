import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, findingsOf, type FindingInput } from '../../../scripts/review/findings'
import {
  artifactsOf,
  deletePrs,
  enqueueReviews,
  ensureRepo,
  getRun,
  lastFinished,
  openDb,
  publishHeadlessReview,
  purgeable,
  purgeRepo,
  recordUsage,
  Refused,
  renewHeadlessLease,
  runsOf,
  stagesOf,
  stageStep,
  SCHEMA_VERSION,
  startRun,
  usageHistory,
  usageOf,
  type Db,
  type OpenContext,
  type StartRun,
} from '../../../scripts/review/state'

let dir: string
let path: string
let db: Db
let repo: number
const ctx: OpenContext = { identity: { key: 'example.com/o/r', remote: 'https://example.com/o/r.git', rootCommit: 'c'.repeat(40) }, root: '/repo' }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-state-'))
  path = join(dir, 'state.db')
  db = openDb(path)
  repo = ensureRepo(db, ctx.identity, ctx.root)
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

/** Rows as a database written by an older ReviewKit held them: run ids, not keys. */
function legacyRun(old: Db, r: { id: string; head?: string; state?: string; stages?: [string, string][] }) {
  const [pr, seq] = r.id.split('-').map(Number)
  old.prepare(
    `INSERT INTO runs (id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at)
     VALUES (?, ?, ?, '/repo', 'b', 'b', ?, 'standard', 0, NULL, ?, '2026-01-01T00:00:00.000Z')`,
  ).run(r.id, pr, seq, r.head ?? 'h', r.state ?? 'active')
  for (const [stage, state] of r.stages ?? []) {
    old.prepare('INSERT INTO stages (run, stage, state) VALUES (?, ?, ?)').run(r.id, stage, state)
  }
}

/** A database at an older schema, filled by `fill`, closed. */
function legacyDb(version: number, fill: (old: Db) => void) {
  db.close()
  rmSync(path, { force: true })
  const old = openDb(path, undefined, version)
  fill(old)
  old.close()
}

describe('runs', () => {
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
    const second = started(startRun(db, start(), { replace: true }))
    expect(second.id).toBe('42-2')
    expect(getRun(db, repo, first.id)?.state).toBe('abandoned')
    expect(() => stageStep(db, first.key, 'begin', 'plan')).toThrow(/replaced/)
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
    expect(deletePrs(db, repo, run.root, [run.pr])).toBe(1)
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
    expect(getRun(db, repo, first.id)?.state).toBe('abandoned')
    expect(() => publishHeadlessReview(db, first.key, () => { throw new Error('old run published') })).toThrow('lost its headless claim')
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
    expect(() => stageStep(db, 9999, 'begin', 'plan')).toThrow(/no such run/)
  })
})

describe('repos', () => {
  const otherCtx = { key: 'example.com/o/other', remote: 'https://example.com/o/other.git', rootCommit: 'd'.repeat(40) }

  it('keeps the same PR numbers in two repos apart', () => {
    const other = ensureRepo(db, otherCtx, '/other')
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

  it('resolves every checkout of a repo to one row, and keeps history when it gains a remote', () => {
    expect(ensureRepo(db, ctx.identity, '/worktree')).toBe(repo)
    const local = { key: 'e'.repeat(40), remote: null, rootCommit: 'e'.repeat(40) }
    const id = ensureRepo(db, local, '/local')
    expect(ensureRepo(db, { key: 'example.com/o/local', remote: 'git@example.com:o/local.git', rootCommit: 'e'.repeat(40) }, '/local')).toBe(id)
    expect(db.prepare('SELECT key, last_root FROM repos WHERE id = ?').get(id)).toEqual({ key: 'example.com/o/local', last_root: '/local' })
  })

  it("keeps another repo's queue when this repo's watcher prunes its own", () => {
    const other = ensureRepo(db, otherCtx, '/other')
    const head = { pr: 5, head: 'x' }
    expect(enqueueReviews(db, other, [head], [head])).toEqual([head])
    expect(enqueueReviews(db, repo, [], [])).toEqual([])
    expect(enqueueReviews(db, other, [head], [head])).toEqual([head])
  })
})

describe('purge', () => {
  it("removes this repo's unfinished runs and keeps finished ones, with their records", () => {
    const other = ensureRepo(db, { key: 'example.com/o/other', remote: null, rootCommit: null }, '/other')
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

describe('migrations', () => {
  it('preserves v1 runs, stages, artifacts and usage, under the repo that opens it', () => {
    legacyDb(1, (old) => {
      legacyRun(old, { id: '42-1', stages: [['plan', 'running']] })
      old.prepare("INSERT INTO artifacts (run, path, sha256) VALUES ('42-1', 'meta.json', ?)").run('a'.repeat(64))
      old.exec("INSERT INTO usage (run, level, diff_bytes, input_tokens) VALUES ('42-1', 'standard', 321, 654)")
    })
    db = openDb(path, ctx)
    const run = getRun(db, repo, '42-1')!
    expect(run).toMatchObject({ repo, pr: 42, seq: 1, state: 'active', workspace: '.review/pr-42/runs/1' })
    expect(stagesOf(db, run.key)[0]).toMatchObject({ stage: 'plan', state: 'running' })
    expect(artifactsOf(db, run.key)).toEqual([{ path: 'meta.json', sha256: 'a'.repeat(64) }])
    expect(usageOf(db, run.key)).toEqual({ level: 'standard', diffBytes: 321, inputTokens: 654 })
    expect(started(startRun(db, start({ head: 'n' }))).id).toBe('42-2')
  })

  it('keeps every child row, in order, when v8 rebuilds the tables', () => {
    legacyDb(7, (old) => {
      legacyRun(old, { id: '1-1', state: 'finished', stages: [['plan', 'done'], ['report', 'done']] })
      legacyRun(old, { id: '1-2', stages: [['plan', 'running']] })
      old.exec(`INSERT INTO run_sequences (pr, seq) VALUES (1, 3);
        INSERT INTO review_queue (pr, head, completed) VALUES (1, 'h', 1), (2, 'p', 0);`)
      const finding = old.prepare(`INSERT INTO findings (run, finding_id, category, risk, path, start_line, end_line, quote, rule, evidence)
        VALUES (?, ?, 'Blocker', 'H', 'a.ts', 1, 1, 'q', 'r', 'e')`)
      for (const id of ['z', 'a', 'm']) finding.run('1-1', id)
      finding.run('1-2', 'b')
      old.prepare("INSERT INTO artifacts (run, path, sha256) VALUES ('1-2', 'plan.md', 'x')").run()
    })
    db = openDb(path, ctx)
    const counts = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    expect(['runs', 'stages', 'findings', 'artifacts', 'review_queue', 'run_sequences'].map(counts)).toEqual([2, 3, 4, 1, 2, 1])
    const [newer, older] = runsOf(db, repo, 1)
    expect(findingsOf(db, older.key).map((f) => f.findingId)).toEqual(['z', 'a', 'm'])
    expect(findingsOf(db, newer.key).map((f) => f.findingId)).toEqual(['b'])
    expect(enqueueReviews(db, repo, [{ pr: 2, head: 'p' }], [{ pr: 2, head: 'p' }])).toEqual([{ pr: 2, head: 'p' }])
    expect(started(startRun(db, start({ pr: 1, head: 'n' }))).id).toBe('1-4')
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    // Foreign keys are back on: deleting a run takes its rows with it.
    db.prepare('DELETE FROM runs WHERE key = ?').run(older.key)
    expect(counts('findings')).toBe(1)
  })

  it('backfills receipts for completed legacy reports and skips unfinished and abandoned runs', () => {
    const report = [['plan', 'done'], ['report', 'done']] as [string, string][]
    legacyDb(4, (old) => {
      legacyRun(old, { id: '1-1', head: 'one', state: 'finished', stages: report })
      legacyRun(old, { id: '2-1', head: 'two' })
      legacyRun(old, { id: '3-1', head: 'three', state: 'abandoned', stages: report })
      legacyRun(old, { id: '3-2', head: 'three' })
    })
    db = openDb(path, ctx)
    const heads = [{ pr: 1, head: 'one' }, { pr: 2, head: 'two' }, { pr: 3, head: 'three' }]
    expect(enqueueReviews(db, repo, heads, heads)).toEqual(heads.slice(1))
  })

  it("refuses to upgrade an old database with runs when it doesn't know their repo", () => {
    legacyDb(7, (old) => legacyRun(old, { id: '1-1' }))
    expect(() => openDb(path)).toThrow(/predates per-repo records/)
    db = openDb(path, ctx)
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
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
    const other = ensureRepo(db, { key: 'example.com/o/other', remote: null, rootCommit: null }, '/other')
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
    expect(deletePrs(db, repo, '/repo', [42])).toBe(1)
    expect(runsOf(db, repo, 42)).toEqual([])
    expect(db.prepare('SELECT COUNT(*) AS n FROM stages WHERE run = ?').get(run.key)).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage').get()).toEqual({ n: 0 })
    expect(runsOf(db, repo, 7)).toHaveLength(1)
  })
})

describe('two processes racing to start a run', () => {
  it('start exactly one run between them', async () => {
    const { spawn } = await import('node:child_process')
    const state = join(__dirname, '..', '..', '..', 'scripts', 'review', 'state.ts')
    const script = `
      import { openDb, startRun } from ${JSON.stringify(state)}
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
