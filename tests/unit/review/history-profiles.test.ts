// History by run profile (#122, step 4): which runs count as code-review history. Every query
// that keeps QA runs out of incremental bases, reviewed heads, finding lifecycle, estimates,
// retention, stats and stage yield is run against one database, and its output pinned.
//
// The database is tests/fixtures/profiles/history.sql. It was seeded by `seed()` below on main's
// code before the profiles took over the filtering, so it holds runs exactly as main stores them:
// code reviews and QA runs at every level, a run from before purposes and settings were recorded
// (no config), a Quick run, Lite escalation and fast approval, findings with decisions and
// resolutions, usage, estimates and receipts.
//
// The expected output is tests/fixtures/profiles/history.json, also written on main. To reseed
// after a schema change (which changes behaviour, so say so in the PR), run:
//   REVIEWKIT_SEED_HISTORY=1 pnpm vitest run tests/unit/review/history-profiles.test.ts -u
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { estimateReview } from '../../../scripts/review/estimate'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { baselineFindings, findingStats, ledger, recordDecision, recordLifecycle, runStatus } from '../../../scripts/review/lifecycle'
import { STAGES, type Stage } from '../../../scripts/review/runs'
import { ensureRepo, openDb, targetNumber, type Db } from '../../../scripts/review/db'
import { runsOf, saveReviewRecord, stagesOf, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { reviewOfHead, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { finishedRuns, lastFinished, recordUsage, retentionCandidates, saveRunEstimate, saveUsageCollection, stageHistory, usageHistory } from '../../../scripts/review/history'
import { statsCsv, statsExport, statsSummary } from '../../../scripts/review/stats-export'
import { pageViews } from '../../../scripts/review/analytics'

const root = resolve(__dirname, '../../..')
const SQL = join(root, 'tests', 'fixtures', 'profiles', 'history.sql')
const NOW = Date.parse('2026-06-01T12:00:00.000Z')

// ---- the seed (run on main's code; see the header) ----

const MODELS = { explain: 'sonnet', explainDeep: 'opus', nearby: 'haiku', verify: 'haiku' }
const baseConfig = (over: Partial<RunConfig> = {}): RunConfig => ({
  schema: 1, version: '0.2.0', host: 'claude', diffBytes: 4_000, subagents: true, explainInline: false,
  stages: { nearby: true, verifyFindings: true, revertCheck: true, execute: true, handoff: true },
  models: { claude: MODELS, codex: MODELS },
  ...over,
})
const QA_SKIPS = { explain: 'QA run: no code review', audit: 'QA run: no code review', nearby: 'QA run: no code review' }
const LITE_SKIPS = { plan: 'Lite', explain: 'Lite', audit: 'Lite', execute: 'Lite', nearby: 'Lite', handoff: 'Lite' }
const sha = (c: string) => c.repeat(40)

function seed(db: Db): void {
  let clock = NOW - 30 * 86_400_000
  const tick = () => { clock += 60_000; vi.setSystemTime(clock) }
  const repoA = ensureRepo(db, 'example.com/o/a')
  const repoB = ensureRepo(db, 'example.com/o/b')

  const start = (input: Partial<StartRun> & { repo: number; pr: number; head: string; level: string }): Run => {
    tick()
    const result = startRun(db, { root: '/repo', base: sha('b'), mergeBase: sha('b'), incremental: false, previous: null, skip: {}, ...input })
    if (!('started' in result)) throw new Error(`expected a new run: ${JSON.stringify(result)}`)
    return result.started
  }
  /** Every stage that may begin, begun and done in order, up to and including `until`. */
  const advance = (run: Run, until: Stage = 'finish') => {
    for (const stage of STAGES) {
      const row = stagesOf(db, run.key).find((s) => s.stage === stage)
      if (!row || row.state !== 'pending') {
        if (stage === until) break
        continue
      }
      tick()
      stageStep(db, run.key, 'begin', stage, undefined, { model: 'sonnet' })
      tick()
      stageStep(db, run.key, 'done', stage, undefined, { model: 'sonnet' })
      if (stage === until) break
    }
  }
  const finish = (run: Run) => {
    advance(run, 'report')
    advance(run, 'handoff')
    // As `stage done finish` does: the lifecycle is recorded as the run finishes.
    recordLifecycle(db, run)
    advance(run, 'finish')
    return run
  }
  let n = 0
  const finding = (over: Partial<FindingInput> = {}): FindingInput => ({
    category: 'Should fix', risk: 'M', path: 'src/app.ts', startLine: 10 + n, endLine: 12 + n, quote: `line ${n++}`, rule: 'R1', evidence: 'Seen.', ...over,
  })
  const usage = (run: Run, level: string, diffBytes: number, input: number) => {
    recordUsage(db, run.key, { level: level as never, diffBytes, inputTokens: input })
    saveUsageCollection(db, run.key, {
      schema: 1, collectedAt: new Date(clock).toISOString(), phase: 'closeout', gaps: [], summary: {
        pr: run.pr, start: run.createdAt, sessions: { claude: 1, codex: 0 },
        rows: ['plan', 'explain', 'audit', 'execute', 'report'].map((stage, i) => ({
          stage, agent: 'claude', model: 'sonnet', calls: 1, tokens: { input: input / 5 + i, cacheWrite: 10, cacheRead: 100, output: 50 },
        })),
        total: { calls: 5, tokens: { input, cacheWrite: 50, cacheRead: 500, output: 250 } },
      },
    } as never)
  }
  const estimate = (run: Run, level: string) => saveRunEstimate(db, run.key, {
    schema: 1, madeAt: new Date(clock).toISOString(), level, incremental: false, diffBytes: 4_000, explainInline: false, skipped: [],
    basis: 'total', inputTokens: 100_000, samples: 0, tokens: null, stages: [], missingStages: [], wholeReview: { inputTokens: 100_000, samples: 0 },
    usual: null, size: null, confirm: false, why: null,
  } as never)

  // PR 1: an automatic Lite review with fast approval, a Standard review escalating from it on its head,
  // then a QA run of the same head, and a QA run still active.
  const coverage = [{ path: 'src/app.ts', lines: [[1, 40]] as [number, number][] }]
  const lite = start({
    repo: repoA, pr: 1, head: sha('1'), level: 'lite', skip: LITE_SKIPS,
    config: baseConfig({ routing: { source: 'automatic', automatic: 'lite', reason: '1 change region in 1 file, 3 non-trivial lines' }, coverage,
      fastApproval: { sourceLines: coverage, testLines: [], removedBehaviour: false, riskySignal: false, incomplete: false } }),
  })
  addFinding(db, repoA, lite.id, finding({ category: 'Follow-up', risk: 'L' }))
  finish(lite)
  saveReviewRecord(db, lite.key, { markdown: '# Lite', review: { findings: [], verdict: { fastApproval: { outcome: 'closer-look', reasons: ['uncovered-change'] } } } } as never)
  usage(lite, 'lite', 1_000, 40_000)
  const escalation = start({
    repo: repoA, pr: 1, head: sha('1'), level: 'standard', skip: { nearby: 'Standard: runs at Deep and Ultra' },
    config: baseConfig({ routing: { source: 'override', automatic: 'lite', reason: '--standard override' }, escalates: { run: lite.id, head: sha('1'), covered: coverage } }),
  })
  const missed = addFinding(db, repoA, escalation.id, finding({ category: 'Blocker', risk: 'H', startLine: 5, endLine: 6 }))
  addFinding(db, repoA, escalation.id, finding({ path: 'src/other.ts' }))
  finish(escalation)
  recordDecision(db, escalation, [missed.findingId], 'filed')
  usage(escalation, 'standard', 1_000, 600_000)
  estimate(escalation, 'standard')
  const qa1 = start({ repo: repoA, pr: 1, head: sha('1'), level: 'standard', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) })
  finish(qa1)
  usage(qa1, 'standard', 1_000, 9)
  start({ repo: repoA, pr: 1, head: sha('2'), level: 'deep', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) })

  // PR 2: Deep with findings, a newer QA run, then an incremental Ultra review on top of the Deep one.
  const deep = start({ repo: repoA, pr: 2, head: sha('3'), level: 'deep', config: baseConfig() })
  const kept = addFinding(db, repoA, deep.id, finding({ rule: 'kept' }))
  const fixed = addFinding(db, repoA, deep.id, finding({ rule: 'fixed', category: 'Blocker', risk: 'H' }))
  const dropped = addFinding(db, repoA, deep.id, finding({ rule: 'dropped', category: 'Test improvement', risk: 'L' }))
  advance(deep, 'report')
  recordDecision(db, deep, [dropped.findingId], 'dismissed', 'Handled at src/app.ts:3', 'contradicted')
  finish(deep)
  recordDecision(db, deep, [kept.findingId], 'filed')
  usage(deep, 'deep', 8_000, 1_400_000)
  estimate(deep, 'deep')
  const qa2 = start({ repo: repoA, pr: 2, head: sha('4'), level: 'deep', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) })
  finish(qa2)
  usage(qa2, 'deep', 8_000, 7)
  const ultra = start({
    repo: repoA, pr: 2, head: sha('5'), level: 'ultra', incremental: true, previous: deep.id,
    config: baseConfig({ stages: { nearby: true, verifyFindings: true, revertCheck: true, execute: true, handoff: true, secondExplain: true, securityLens: true, mutation: true } }),
  })
  addFinding(db, repoA, ultra.id, { ...kept, quote: kept.quote })
  addFinding(db, repoA, ultra.id, finding({ rule: 'new in ultra' }))
  void fixed
  finish(ultra)
  usage(ultra, 'ultra', 2_000, 2_000_000)

  // PR 3: only QA runs finished, and an interactive code review and QA run left active on their reports.
  finish(start({ repo: repoA, pr: 3, head: sha('6'), level: 'standard', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) }))
  const qa3 = finish(start({ repo: repoA, pr: 3, head: sha('7'), level: 'deep', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) }))
  usage(qa3, 'deep', 3_000, 5)
  advance(start({ repo: repoA, pr: 3, head: sha('8'), level: 'standard', skip: { nearby: 'Standard: runs at Deep and Ultra' }, config: baseConfig() }), 'audit')
  advance(start({ repo: repoA, pr: 3, head: sha('9'), level: 'standard', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) }), 'execute')

  // PR 4: a Quick run from before settings were recorded, and a Deep review after it.
  const quick = start({ repo: repoA, pr: 4, head: sha('a'), level: 'quick', skip: { nearby: 'Quick', execute: 'Quick' } })
  addFinding(db, repoA, quick.id, finding())
  finish(quick)
  usage(quick, 'quick', 500, 150_000)
  const deep4 = start({ repo: repoA, pr: 4, head: sha('c'), level: 'deep', config: baseConfig() })
  finish(deep4)
  usage(deep4, 'deep', 9_000, 1_600_000)

  // A local target: a Lite review, then a QA run of the same commit.
  const local = targetNumber(db, repoA, 'local-cccccccccc', true)!
  finish(start({ repo: repoA, pr: local, target: 'local-cccccccccc', head: sha('c'), level: 'lite', skip: LITE_SKIPS, config: baseConfig({ coverage }) }))
  finish(start({ repo: repoA, pr: local, target: 'local-cccccccccc', head: sha('c'), level: 'standard', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) }))

  // Repository B: a headless Standard review, and a QA run that is the PR's newest.
  const headless = start({ repo: repoB, pr: 7, head: sha('d'), level: 'standard', mode: 'headless', skip: { nearby: 'Standard: runs at Deep and Ultra', execute: 'headless review does not run PR code', handoff: 'headless Phase A' }, config: baseConfig() })
  addFinding(db, repoB, headless.id, finding({ category: 'Blocker', risk: 'H' }))
  db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE key = ?').run(headless.key)
  finish(headless)
  usage(headless, 'standard', 2_000, 500_000)
  const qaB = finish(start({ repo: repoB, pr: 7, head: sha('e'), level: 'standard', skip: QA_SKIPS, config: baseConfig({ purpose: 'testing' }) }))
  usage(qaB, 'standard', 2_000, 3)
}

/** The database as SQL: its schema, then every row of every table in rowid order. */
function dump(db: DatabaseSync): string {
  const literal = (value: SQLOutputValue): string =>
    value === null ? 'NULL' : typeof value === 'number' || typeof value === 'bigint' ? String(value)
      : typeof value === 'string' ? `'${value.replace(/'/g, "''")}'` : `X'${Buffer.from(value).toString('hex')}'`
  const objects = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name").all() as { type: string; name: string; sql: string }[]
  const tables = objects.filter((o) => o.type === 'table').map((o) => o.name)
  const lines = ['PRAGMA foreign_keys = OFF;', `PRAGMA user_version = ${(db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version};`, 'BEGIN;']
  for (const o of objects.filter((x) => x.type === 'table')) lines.push(`${o.sql};`)
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()) {
      lines.push(`INSERT INTO "${table}" VALUES (${Object.values(row).map(literal).join(', ')});`)
    }
  }
  for (const o of objects.filter((x) => x.type !== 'table')) lines.push(`${o.sql};`)
  lines.push('COMMIT;')
  return lines.join('\n') + '\n'
}

// ---- what the queries return ----

const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A fresh copy of the fixture database. */
function fixtureDb(): { db: Db; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'reviewkit-history-'))
  dirs.push(dir)
  const path = join(dir, 'state.db')
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const raw = new DatabaseSync(path)
  raw.exec(readFileSync(SQL, 'utf8'))
  raw.close()
  return { db: openDb(path), path }
}

const ids = (runs: { id: string }[] | undefined) => runs?.map((run) => run.id)
const headResult = (result: ReturnType<typeof reviewOfHead>) =>
  !result ? null : 'reviewed' in result ? { reviewed: result.reviewed.id } : 'active' in result ? { active: result.active.id } : result

function rows(db: Db, sql: string): unknown[] {
  return db.prepare(sql).all().map((row) => ({ ...row }))
}

function queries(db: Db): Record<string, unknown> {
  const repos = (db.prepare('SELECT id, key FROM repos ORDER BY id').all() as { id: number; key: string }[])
  const out: Record<string, unknown> = {}
  for (const { id: repo, key } of repos) {
    const prs = (db.prepare('SELECT DISTINCT pr FROM runs WHERE repo = ? ORDER BY pr').all(repo) as { pr: number }[]).map(({ pr }) => pr)
    const heads = db.prepare('SELECT DISTINCT pr, head FROM runs WHERE repo = ? ORDER BY pr, head').all(repo) as { pr: number; head: string }[]
    const all = prs.flatMap((pr) => runsOf(db, repo, pr))
    const finished = all.filter((run) => run.state === 'finished')
    out[key] = {
      lastFinished: Object.fromEntries(prs.map((pr) => [pr, lastFinished(db, repo, pr)?.id ?? null])),
      reviewOfHead: heads.map(({ pr, head }) => ({ pr, head: head.slice(0, 4), result: headResult(reviewOfHead(db, repo, pr, head)) })),
      usageHistory: usageHistory(db, repo),
      usageHistoryExcept: Object.fromEntries(prs.map((pr) => [pr, usageHistory(db, repo, pr)])),
      stageHistory: stageHistory(db, repo),
      finishedRuns: finishedRuns(db, repo).map(({ id, findingCount }) => ({ id, findingCount })),
      retention: {
        perPr1: ids(retentionCandidates(db, repo, new Set(), { perPr: 1 })),
        perPr1Open: ids(retentionCandidates(db, repo, new Set(prs), { perPr: 1 })),
        perPr2: ids(retentionCandidates(db, repo, new Set(), { perPr: 2 })),
        days10: ids(retentionCandidates(db, repo, new Set(), { days: 10 })),
        exceptEach: Object.fromEntries(prs.map((pr) => [pr, ids(retentionCandidates(db, repo, new Set(), { perPr: 1 }, pr))])),
      },
      perRun: Object.fromEntries(finished.map((run) => [run.id + (run.pr < 0 ? ` (${run.target})` : ` (PR ${run.pr})`), {
        ledger: ledger(db, run), baseline: baselineFindings(db, run), status: runStatus(db, run),
      }])),
      estimates: Object.fromEntries(['lite', 'standard', 'deep', 'ultra', 'quick'].map((level) => [level, estimateReview({
        level: level as never, incremental: false, diffBytes: 5_000, explainInline: false, skip: {},
        history: usageHistory(db, repo), stageHistory: stageHistory(db, repo), now: new Date(NOW),
      })])),
    }
  }
  out.findingStats = {
    all: findingStats(db, {}),
    ...Object.fromEntries(repos.map(({ id, key }) => [key, findingStats(db, id)])),
  }
  const doc = statsExport(db, {})
  out.statsExport = doc
  out.statsSummary = statsSummary(doc)
  out.statsCsv = Object.fromEntries((['runs', 'stages', 'findings'] as const).map((kind) => [kind, statsCsv(doc, kind)]))
  out.analytics = pageViews(doc)
  out.statsByRepo = Object.fromEntries(repos.map(({ id, key }) => [key, statsExport(db, { repo: id })]))
  return out
}

/** What finishing and reporting do with history: the lifecycle rows and reviewed-head receipts they write. */
function writes(db: Db): Record<string, unknown> {
  const active = db.prepare("SELECT key, id, repo FROM runs WHERE state = 'active' ORDER BY key").all() as { key: number; id: string; repo: number }[]
  const out: Record<string, unknown> = {}
  for (const { key, id, repo } of active) {
    const steps: string[] = []
    for (const stage of STAGES) {
      const state = stagesOf(db, key).find((s) => s.stage === stage)?.state
      if (state !== 'pending' && state !== 'running') continue
      try {
        if (state === 'pending') stageStep(db, key, 'begin', stage)
        stageStep(db, key, 'done', stage)
        steps.push(stage)
      } catch (error) {
        steps.push(`${stage}: ${(error as Error).message}`)
      }
      if (stage === 'report') break
    }
    let finding: string
    try {
      finding = addFinding(db, repo, id, { category: 'Should fix', risk: 'M', path: 'src/x.ts', startLine: 1, endLine: 1, quote: 'q', rule: 'R', evidence: 'E' }).findingId
    } catch (error) {
      finding = `refused: ${(error as Error).message}`
    }
    out[id] = { steps, finding: finding.startsWith('refused') ? finding : 'added' }
  }
  for (const run of db.prepare("SELECT key FROM runs WHERE state = 'finished' ORDER BY key").all() as { key: number }[]) {
    db.prepare('UPDATE runs SET findings_tracked_at = NULL WHERE key = ?').run(run.key)
    db.prepare('DELETE FROM finding_status WHERE run = ? AND kind = ?').run(run.key, 'lifecycle')
  }
  for (const repo of (db.prepare('SELECT id FROM repos ORDER BY id').all() as { id: number }[]).map(({ id }) => id)) {
    for (const pr of (db.prepare('SELECT DISTINCT pr FROM runs WHERE repo = ? ORDER BY pr').all(repo) as { pr: number }[]).map(({ pr }) => pr)) {
      for (const run of runsOf(db, repo, pr).filter((r) => r.state === 'finished').sort((a, b) => a.key - b.key)) recordLifecycle(db, run)
    }
  }
  out.reviewQueue = rows(db, 'SELECT repo, pr, substr(head, 1, 4) AS head, completed FROM review_queue ORDER BY repo, pr, head')
  out.findingStatus = rows(db, 'SELECT run, kind, finding_id, track, status, dismissal_kind FROM finding_status ORDER BY run, kind, finding_id')
  out.tracked = rows(db, 'SELECT id, findings_tracked_at IS NOT NULL AS tracked FROM runs ORDER BY key')
  return out
}

describe('code-review history (characterization)', () => {
  it('every history query returns what it returned on main', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    if (process.env.REVIEWKIT_SEED_HISTORY) {
      const dir = mkdtempSync(join(tmpdir(), 'reviewkit-history-seed-'))
      dirs.push(dir)
      const seeded = openDb(join(dir, 'state.db'))
      seed(seeded)
      writeFileSync(SQL, dump(seeded))
      seeded.close()
    }
    vi.setSystemTime(NOW)
    const { db } = fixtureDb()
    const read = queries(db)
    const written = writes(db)
    db.close()
    await expect(JSON.stringify({ read, written }, null, 1) + '\n').toMatchFileSnapshot('../../fixtures/profiles/history.json')
  })
})
