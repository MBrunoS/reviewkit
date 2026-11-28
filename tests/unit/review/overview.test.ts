import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { findingStats, recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { repoAnalytics, repoOverview } from '../../../scripts/review/overview'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { SETTINGS_OFF, TURNED_OFF } from '../../../scripts/review/skip-reasons'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import type { Run, RunConfig } from '../../../scripts/review/run-records'
import { abandonRun, cancelRun, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { saveUsageCollection } from '../../../scripts/review/history'
import { stageOutcomes, statsExport, statsSummary } from '../../../scripts/review/stats-export'
import type { UsageRow } from '../../../scripts/review/attribution'
import type { UsageCollection } from '../../../scripts/review/usage'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-overview-'))
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const config: RunConfig = {
  schema: 1, version: '0.2.0', host: 'claude', diffBytes: 1200, subagents: true,
  stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models, budget: { tokens: 500_000, limits: DEFAULT_SETTINGS.budget.limits, headless: DEFAULT_SETTINGS.budget.headless },
}

const start = (over: Partial<StartRun> = {}): Run => {
  const result = startRun(db, {
    repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, config, ...over,
  })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

/** Walk a run to finish. `track` false finishes it the way a version before statuses did. */
function finish(run: Run, { track = true }: { track?: boolean } = {}) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage)
    stageStep(db, run.key, 'done', stage, undefined, { model: 'claude-test' })
  }
  stageStep(db, run.key, 'skip', 'execute', SETTINGS_OFF)
  stageStep(db, run.key, 'skip', 'nearby', TURNED_OFF)
  stageStep(db, run.key, 'begin', 'report')
  stageStep(db, run.key, 'done', 'report')
  stageStep(db, run.key, 'skip', 'handoff', SETTINGS_OFF)
  stageStep(db, run.key, 'begin', 'finish')
  stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => track && recordLifecycle(db, current) })
}

const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})

const tokens = (input: number, output: number) => ({ input, cacheWrite: 0, cacheRead: input * 10, output })
const usage = (rows: UsageRow[]): UsageCollection => {
  const total = { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }
  for (const row of rows) {
    total.calls += row.calls
    for (const key of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) total.tokens[key] += row.tokens[key]
  }
  return {
    schema: 1, collectedAt: '2026-11-10T12:00:00.000Z', phase: 'closeout',
    summary: { pr: 42, start: '2026-11-10T10:00:00.000Z', sessions: { claude: 1, codex: 0 }, rows, total },
    gaps: [],
  }
}

describe('repoOverview', () => {
  it('counts nothing for a repository without runs', () => {
    // The stats export's part, as `status --json` has it.
    const { yield: stageYield, outcomes, stages, lite } = repoAnalytics(db, repo)
    const doc = statsExport(db, { repo })
    expect({ stageYield, findingOutcomes: outcomes, lite }).toEqual({ stageYield: doc.stageYield, findingOutcomes: doc.findingOutcomes, lite: doc.lite })
    expect(stages).toEqual({ reviews: 0, rows: [] })
    expect(repoOverview(db, repo)).toEqual({
      repository: 'example.com/o/r',
      runs: {
        total: {
          total: 0, finished: 0, active: 0, preparing: 0,
          interrupted: { total: 0, failed: 0, interrupted: 0, unknown: 0 },
          abandoned: { total: 0, cancelled: 0, replaced: 0, setupFailed: 0, stale: 0, unknown: 0 },
        },
        levels: [], notReviews: 0,
      },
      tokens: { runs: { measured: 0, unmeasured: 0 }, total: { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, inputTokens: 0 }, stages: [], levels: [] },
      findings: {
        runs: { tracked: 0, untracked: 0 }, total: 0, tracked: 0, filed: 0, dismissed: 0,
        dismissedByKind: { contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0 }, resolved: 0, open: 0, unknown: 0,
      },
    })
  })

  it('counts runs by outcome and level, reading an expired headless lease as interrupted', () => {
    finish(start({ pr: 1 }))
    finish(start({ pr: 2, level: 'deep' }))
    start({ pr: 3 })
    cancelRun(db, start({ pr: 4 }).key)
    abandonRun(db, start({ pr: 5, level: 'deep' }).key, 'replaced')
    abandonRun(db, start({ pr: 6, level: 'lite' }).key, 'setup failed')
    const old = start({ pr: 7 })
    // Abandoned before dispositions were recorded.
    db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE key = ?").run('2026-01-01T00:00:00.000Z', old.key)
    const failed = start({ pr: 8 })
    db.prepare("UPDATE runs SET state = 'interrupted', disposition = 'failed' WHERE key = ?").run(failed.key)
    const lapsed = start({ pr: 9 })
    db.prepare("UPDATE runs SET mode = 'headless', headless_lease_until = ? WHERE key = ?").run(Date.now() - 1000, lapsed.key)
    const preparing = start({ pr: 10 })
    db.prepare("UPDATE runs SET state = 'preparing' WHERE key = ?").run(preparing.key)
    finish(start({ pr: 11, config: { ...config, purpose: 'testing' } }))

    const { runs } = repoOverview(db, repo)
    expect(runs.total).toEqual({
      total: 11, finished: 3, active: 1, preparing: 1,
      interrupted: { total: 2, failed: 1, interrupted: 1, unknown: 0 },
      abandoned: { total: 4, cancelled: 1, replaced: 1, setupFailed: 1, stale: 0, unknown: 1 },
    })
    expect(runs.notReviews).toBe(1)
    expect(runs.levels.map(({ level, runs: { total } }) => [level, total])).toEqual([['deep', 2], ['lite', 1], ['standard', 8]])
    expect(runs.levels[0].runs).toMatchObject({ finished: 1, abandoned: { total: 1, replaced: 1 } })
  })

  it('sums finished runs’ recorded usage by level and stage, and counts runs without a record as unmeasured', () => {
    const first = start({ pr: 1 })
    saveUsageCollection(db, first.key, usage([
      { stage: 'setup', agent: 'claude', model: 'claude-test', calls: 2, tokens: tokens(100, 10) },
      { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 3, tokens: tokens(1000, 100) },
      { stage: 'audit', agent: 'codex', model: 'codex-test', calls: 1, tokens: tokens(500, 50) },
    ]))
    finish(first)
    const deep = start({ pr: 2, level: 'deep' })
    saveUsageCollection(db, deep.key, usage([
      { stage: 'other', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(10, 1) },
      { stage: 'plan', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(200, 20) },
    ]))
    finish(deep)
    finish(start({ pr: 3 }))
    // Usage of a run that never finished is left out.
    const cancelled = start({ pr: 4 })
    saveUsageCollection(db, cancelled.key, usage([{ stage: 'plan', agent: 'claude', model: 'claude-test', calls: 9, tokens: tokens(9000, 9) }]))
    cancelRun(db, cancelled.key)

    const { tokens: used } = repoOverview(db, repo)
    expect(used.runs).toEqual({ measured: 2, unmeasured: 1 })
    expect(used.total).toEqual({ calls: 8, tokens: { input: 1810, cacheWrite: 0, cacheRead: 18100, output: 181 }, inputTokens: 19910 })
    expect(used.stages.map(({ stage, calls, inputTokens }) => [stage, calls, inputTokens])).toEqual([
      ['setup', 2, 1100], ['plan', 1, 2200], ['audit', 4, 16500], ['other', 1, 110],
    ])
    expect(used.levels.map(({ level, runs, total: { inputTokens }, stages }) => [level, runs, inputTokens, stages.map(({ stage }) => stage)])).toEqual([
      ['deep', { measured: 1, unmeasured: 0 }, 2310, ['plan', 'other']],
      ['standard', { measured: 1, unmeasured: 1 }, 17600, ['setup', 'audit']],
    ])
  })

  it('totals what became of findings, as findingStats counts them, with older runs’ findings as unknown', () => {
    const old = start({ pr: 1 })
    addFinding(db, repo, old.id, input({ rule: 'old' }))
    finish(old, { track: false })

    const first = start({ pr: 2 })
    const filed = addFinding(db, repo, first.id, input({ rule: 'filed', quote: 'a()' }))
    const contradicted = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'b()' }))
    const decided = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'c()' }))
    addFinding(db, repo, first.id, input({ rule: 'fixed', quote: 'd()' }))
    addFinding(db, repo, first.id, input({ rule: 'open', quote: 'e()' }))
    finish(first)
    recordDecision(db, first, [filed.findingId], 'filed')
    recordDecision(db, first, [contradicted.findingId], 'dismissed', 'See src/task.ts:3.', 'contradicted')
    recordDecision(db, first, [decided.findingId], 'dismissed', 'Intended.', 'decided')
    // An untyped dismissal, recorded before kinds.
    db.prepare("UPDATE finding_status SET dismissal_kind = NULL WHERE finding_id = ? AND kind = 'decision'").run(decided.findingId)

    // The next head no longer raises `fixed` (resolved) nor `filed` (filed and resolved).
    const second = start({ pr: 2, head: 'h2', base: 'h1', incremental: true, previous: first.id })
    addFinding(db, repo, second.id, input({ rule: 'noise', quote: 'b()' }))
    addFinding(db, repo, second.id, input({ rule: 'noise', quote: 'c()' }))
    addFinding(db, repo, second.id, input({ rule: 'open', quote: 'e()' }))
    finish(second)

    const { findings } = repoOverview(db, repo)
    expect(findings).toEqual({
      runs: { tracked: 2, untracked: 1 }, total: 6, tracked: 5, filed: 1, dismissed: 2,
      dismissedByKind: { contradicted: 1, decided: 0, 'not-worth-it': 0, unknown: 1 }, resolved: 2, open: 1, unknown: 1,
    })
    // The same numbers as `status --verbose`, totalled over rules.
    const { byRule, runs } = findingStats(db, repo)
    expect(runs).toEqual(findings.runs)
    for (const column of ['filed', 'dismissed', 'resolved', 'unknown'] as const) {
      expect(byRule.reduce((sum, row) => sum + row[column], 0), column).toBe(findings[column])
    }
    expect(byRule.reduce((sum, row) => sum + row.findings, 0)).toBe(findings.tracked)
  })

  it('agrees with the stats export’s stage yield on input tokens per level and stage', () => {
    for (const [pr, level] of [[1, 'standard'], [2, 'deep'], [3, 'standard']] as const) {
      const run = start({ pr, level })
      addFinding(db, repo, run.id, input())
      saveUsageCollection(db, run.key, usage([
        { stage: 'setup', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(100 * pr, 1) },
        { stage: 'audit', agent: 'codex', model: 'codex-test', calls: 2, tokens: tokens(300 * pr, 3) },
      ]))
      finish(run)
    }
    const overview = repoOverview(db, repo)
    const { stageYield } = statsExport(db, { repo })
    // Its `unattributed` row counts findings without recorded stages, never tokens.
    const fromYield = stageYield!.levels.map(({ level, total, stages }) => [level, total.inputTokens, stages.filter(({ inputTokens }) => inputTokens !== null).map(({ stage, inputTokens }) => [stage, inputTokens])])
    const fromOverview = overview.tokens.levels.map(({ level, total, stages }) => [level, total.inputTokens, stages.map(({ stage, inputTokens }) => [stage, inputTokens])])
    expect(fromOverview).toEqual(fromYield)
  })
})

describe('repoAnalytics', () => {
  it('is the stats export’s, without the non-findings suggestions; `status --json` keeps them', () => {
    const run = start({ pr: 1 })
    const noise = addFinding(db, repo, run.id, input({ rule: 'noise' }))
    finish(run)
    recordDecision(db, run, [noise.findingId], 'dismissed', 'Intended.', 'decided')
    const { generatedAt: _a, ...full } = statsExport(db, { repo })
    const { generatedAt: _b, ...lean } = statsExport(db, { repo }, { suggestions: false })
    expect(full.nonFindingSuggestions).toEqual([])
    expect('nonFindingSuggestions' in lean).toBe(false)
    const { nonFindingSuggestions: _s, ...rest } = full
    expect(lean).toEqual(rest)
    // The same keys in the same order otherwise: `status --json` is unchanged.
    expect(Object.keys(full)).toEqual(['version', 'generatedBy', 'filters', 'repositories', 'runs', 'findingOutcomes', 'stageYield', 'nonFindingSuggestions', 'lite'])
    const analytics = repoAnalytics(db, repo)
    expect(analytics.outcomes).toEqual(full.findingOutcomes)
    expect(analytics.stages).toEqual({ reviews: 1, rows: stageOutcomes(full.runs) })
  })

  it('lists stages in workflow order, as `status --verbose` lists the ones left failed', () => {
    const run = start({ pr: 1 })
    finish(run)
    // nearby comes after audit and execute in a run, though usage attribution lists it before them.
    db.prepare("UPDATE stages SET state = 'failed', reason = 'boom' WHERE run = ? AND stage IN ('nearby', 'audit', 'execute')").run(run.key)
    const { rows } = repoAnalytics(db, repo).stages
    expect(rows.map(({ stage }) => stage)).toEqual(['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'])
    expect(statsSummary(statsExport(db, { repo }))).toContain('Stages left failed: audit 1 of 1 (100%), execute 1 of 1 (100%), nearby 1 of 1 (100%)')
  })
})
