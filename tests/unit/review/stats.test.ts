import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Review } from '../../../scripts/review/check-review'
import { mergeConfig } from '../../../scripts/review/config'
import type { FastApproval } from '../../../scripts/review/fast-approval'
import { addFinding, type Finding, type FindingInput, type FindingStage } from '../../../scripts/review/findings'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS, SETTINGS_OFF } from '../../../scripts/review/skip-reasons'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { saveReviewRecord, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { saveUsageCollection } from '../../../scripts/review/history'
import { parseSince } from '../../../scripts/review/stats'
import {
  CSV_COLUMNS, CSV_KINDS, csvCell, statsCsv, statsExport, statsProblems, statsSummary, STATS_VERSION,
} from '../../../scripts/review/stats-export'
import type { UsageCollection } from '../../../scripts/review/usage'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-stats-'))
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
    repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, ...over,
  })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

/** Walk a run to finish. `track` false finishes it the way a version before statuses did. */
function finish(run: Run, { track = true, finishedAt }: { track?: boolean; finishedAt?: string } = {}) {
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage)
    stageStep(db, run.key, 'done', stage, undefined, { model: 'claude-test' })
  }
  stageStep(db, run.key, 'skip', 'execute', 'off')
  stageStep(db, run.key, 'skip', 'nearby', 'off')
  stageStep(db, run.key, 'begin', 'report')
  stageStep(db, run.key, 'done', 'report')
  stageStep(db, run.key, 'skip', 'handoff', 'off')
  stageStep(db, run.key, 'begin', 'finish')
  stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => track && recordLifecycle(db, current) })
  if (finishedAt) db.prepare('UPDATE runs SET finished_at = ? WHERE key = ?').run(finishedAt, run.key)
}

const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})

const tokens = (input: number, output: number) => ({ input, cacheWrite: 0, cacheRead: input * 10, output })
const usage = (rows: UsageCollection['summary'] extends infer S ? S extends { rows: infer R } ? R : never : never): UsageCollection => {
  const total = { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }
  for (const row of rows) {
    total.calls += row.calls
    for (const key of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) total.tokens[key] += row.tokens[key]
  }
  return {
    schema: 1, collectedAt: '2026-11-10T12:00:00.000Z', phase: 'closeout',
    summary: { pr: 42, start: '2026-11-10T10:00:00.000Z', sessions: { claude: 1, codex: 0 }, rows, total },
    gaps: ['Collection may omit calls after the closeout snapshot.'],
  }
}

/** Parse our own CSV output: no cell in these fixtures spans lines. */
const table = (csv: string) => {
  const [header, ...rows] = csv.trimEnd().split('\n').map((line) => line.split(','))
  return rows.map((row) => Object.fromEntries(header.map((name, i) => [name, row[i]])))
}

describe('stats export', () => {
  it('exports an empty, valid document and header-only tables when there is no history', () => {
    const doc = statsExport(db, { repo })
    expect(doc).toMatchObject({
      version: STATS_VERSION, repositories: ['example.com/o/r'], runs: [],
      filters: { since: null, pr: null, allRepos: false },
      findingOutcomes: { runs: { tracked: 0, untracked: 0 }, byRule: [], byModel: [] },
    })
    expect(statsProblems(doc)).toEqual([])
    for (const kind of CSV_KINDS) expect(statsCsv(doc, kind)).toBe(`${CSV_COLUMNS[kind].join(',')}\n`)
    expect(statsSummary(doc)).toEqual(['0 finished reviews in example.com/o/r.'])
  })

  it('leaves measurements an older run never recorded empty, not zero', () => {
    const old = start()
    addFinding(db, repo, old.id, input())
    finish(old, { track: false })
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs).toMatchObject([{
      id: old.id, settings: null, version: null, usage: null, estimate: null, outcomes: null, resolvedFindings: null,
      gaps: ['No usage was recorded for this run.'],
      findings: { total: 1, byCategory: { 'Should fix': 1, Blocker: 0 }, items: [{ status: 'unknown', decision: null, models: [], track: null }] },
    }])
    const [row] = table(statsCsv(doc, 'runs'))
    for (const column of ['host', 'subagents', 'budget_tokens', 'calls', 'input_tokens', 'total_tokens', 'usage_collected_at', 'new', 'filed', 'estimated_input_tokens']) {
      expect(row[column], column).toBe('')
    }
    expect(row).toMatchObject({ findings: '1', should_fix: '1', blocker: '0', expected_paths: '' })
    const stages = table(statsCsv(doc, 'stages'))
    expect(stages.map(({ stage }) => stage)).toEqual(['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'])
    expect(stages.every(({ calls, input_tokens }) => calls === '' && input_tokens === '')).toBe(true)
    expect(stages.find(({ stage }) => stage === 'execute')).toMatchObject({ state: 'skipped', reason: 'off', elapsed_ms: '' })
    expect(table(statsCsv(doc, 'findings'))).toMatchObject([{ run: old.id, status: 'unknown', decision: '', models: '' }])
    expect(doc.findingOutcomes).toMatchObject({ runs: { tracked: 0, untracked: 1 }, byRule: [{ rule: 'retry', unknown: 1, findings: 0 }] })
  })

  it('treats a review kept only as Markdown as having unknown findings', () => {
    const old = start()
    finish(old, { track: false })
    saveReviewRecord(db, old.key, { markdown: '# Review\n' })
    const doc = statsExport(db, { repo })
    expect(doc.runs[0].findings).toBeNull()
    expect(statsProblems(doc)).toEqual([])
    expect(table(statsCsv(doc, 'runs'))[0]).toMatchObject({ findings: '', blocker: '' })
    expect(statsCsv(doc, 'findings')).toBe(`${CSV_COLUMNS.findings.join(',')}\n`)
  })

  it('exports settings, usage by stage and model, and an incremental run’s finding outcomes', () => {
    const project = mergeConfig({ paths: { test: ['private-path'] }, revert: { runners: [{ match: '.', command: 'private-runner' }] } })
    const first = start({ config: { ...config, project }, scope: { expectedPaths: ['src/'], outsidePaths: ['docs/a.md'] } })
    const kept = addFinding(db, repo, first.id, input())
    const fixed = addFinding(db, repo, first.id, input({ rule: 'tests', quote: 'it.skip(', category: 'Blocker', risk: 'H' }))
    saveUsageCollection(db, first.key, usage([
      { stage: 'setup', agent: 'claude', model: 'claude-test', calls: 2, tokens: tokens(100, 10) },
      { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 3, tokens: tokens(1000, 100) },
      { stage: 'audit', agent: 'codex', model: 'codex-test', calls: 1, tokens: tokens(500, 50) },
    ]))
    finish(first)
    recordDecision(db, first, [kept.findingId], 'filed', 'https://example.com/issues/1')

    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id, config })
    addFinding(db, repo, second.id, input({ startLine: 9, endLine: 10 }))
    finish(second)

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    const [one, two] = doc.runs
    expect(one.settings).toEqual(config)
    expect(one).toMatchObject({
      id: first.id, incremental: false, version: '0.2.0', settings: { host: 'claude', subagents: true },
      scope: { expectedPaths: ['src/'] },
      usage: { phase: 'closeout', total: { calls: 6 } },
      findings: { total: 2, byCategory: { Blocker: 1, 'Should fix': 1 } },
      outcomes: { new: 2, stillThere: 0, resolved: 0, filed: 1, dismissed: 0 },
    })
    expect(two).toMatchObject({
      id: second.id, incremental: true, previous: first.id, usage: null,
      outcomes: { new: 0, stillThere: 1, resolved: 1, filed: 0, dismissed: 0 },
      findings: { items: [{ findingId: kept.findingId, status: 'still there', startLine: 9 }] },
    })
    expect(doc.findingOutcomes.byRule).toEqual([
      { rule: 'retry', findings: 1, filed: 1, dismissed: 0, resolved: 0, unknown: 0, dismissedByKind: { contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0 } },
      { rule: 'tests', findings: 1, filed: 0, dismissed: 0, resolved: 1, unknown: 0, dismissedByKind: { contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0 } },
    ])
    expect(fixed.findingId).not.toBe(kept.findingId)
    // Tracks link a finding across runs; the run that stopped raising one lists it as resolved.
    expect(one.findings!.items.map(({ findingId, track }) => [findingId, track])).toEqual([[kept.findingId, kept.findingId], [fixed.findingId, fixed.findingId]])
    expect(two.findings!.items[0].track).toBe(kept.findingId)
    // The CSV carries the track too, so a spreadsheet can follow a finding across runs.
    expect(table(statsCsv(doc, 'findings')).map(({ run, finding_id, track }) => [run, finding_id, track])).toEqual([
      [one.id, kept.findingId, kept.findingId], [one.id, fixed.findingId, fixed.findingId], [two.id, two.findings!.items[0].findingId, kept.findingId],
    ])
    expect(one.resolvedFindings).toEqual([])
    expect(two.resolvedFindings).toEqual([{ findingId: fixed.findingId, track: fixed.findingId, rule: 'tests' }])

    const runs = table(statsCsv(doc, 'runs'))
    expect(runs[0]).toMatchObject({
      run: first.id, host: 'claude', subagents: 'true', diff_bytes: '1200', budget_tokens: '500000', expected_paths: '1', outside_paths: '1',
      calls: '6', input_tokens: '1600', cache_read_tokens: '16000', output_tokens: '160', total_tokens: '17760',
      blocker: '1', should_fix: '1', new: '2', filed: '1',
    })
    expect(runs[1]).toMatchObject({ run: second.id, incremental: 'true', previous: first.id, calls: '', still_there: '1', resolved: '1' })

    const stages = table(statsCsv(doc, 'stages')).filter(({ run }) => run === first.id)
    expect(stages.find(({ stage }) => stage === 'audit')).toMatchObject({
      state: 'done', model: 'claude-test', calls: '4', input_tokens: '1500', usage_models: 'claude/claude-test;codex/codex-test',
    })
    expect(stages.find(({ stage }) => stage === 'plan')).toMatchObject({ state: 'done', calls: '' })
    expect(stages.at(-1)).toMatchObject({ stage: 'setup', state: '', calls: '2' })
    expect(Number(stages.find(({ stage }) => stage === 'plan')!.elapsed_ms)).toBeGreaterThanOrEqual(0)

    const findings = table(statsCsv(doc, 'findings'))
    expect(findings.map(({ run, rule, status, decision }) => [run, rule, status, decision])).toEqual([
      [first.id, 'retry', 'new', 'filed'],
      [first.id, 'tests', 'new', ''],
      [second.id, 'retry', 'still there', ''],
    ])

    const summary = statsSummary(doc).join('\n')
    expect(summary).toContain('2 finished reviews in example.com/o/r.')
    expect(summary).toMatch(/standard\t1\t1\t1\t17\.8k/)
    expect(summary).toContain('stages: audit 16.6k, setup 1.1k')
    expect(summary).toContain('models: claude/claude-test 12.2k, codex/codex-test 5.5k')
    expect(summary).toContain('Stages left failed: none.')
    expect(summary).toContain('retry\t1\t1\t0\t0\t0')
  })

  it('filters by PR, by finish date and by repository', () => {
    const early = start({ pr: 1 })
    addFinding(db, repo, early.id, input({ rule: 'early' }))
    finish(early, { finishedAt: '2026-10-01T09:00:00.000Z' })
    const late = start({ pr: 2 })
    addFinding(db, repo, late.id, input({ rule: 'late' }))
    finish(late, { finishedAt: '2026-11-05T09:00:00.000Z' })
    const other = ensureRepo(db, 'example.com/o/other')
    const elsewhere = start({ repo: other, pr: 1 })
    addFinding(db, other, elsewhere.id, input({ rule: 'elsewhere' }))
    finish(elsewhere, { finishedAt: '2026-11-06T09:00:00.000Z' })

    const ids = (doc: ReturnType<typeof statsExport>) => doc.runs.map(({ repository, id }) => `${repository} ${id}`)
    const rules = (doc: ReturnType<typeof statsExport>) => doc.findingOutcomes.byRule.map(({ rule }) => rule)

    const here = statsExport(db, { repo })
    expect(ids(here)).toEqual(['example.com/o/r 1-1', 'example.com/o/r 2-1'])
    expect(rules(here)).toEqual(['early', 'late'])

    const byPr = statsExport(db, { repo, pr: 1 })
    expect(ids(byPr)).toEqual(['example.com/o/r 1-1'])
    expect(rules(byPr)).toEqual(['early'])
    expect(byPr.filters).toEqual({ since: null, pr: 1, allRepos: false })

    const since = statsExport(db, { repo, since: parseSince('2026-11-01') })
    expect(ids(since)).toEqual(['example.com/o/r 2-1'])
    expect(rules(since)).toEqual(['late'])
    expect(since.filters.since).toBe('2026-11-01T00:00:00.000Z')

    const all = statsExport(db, {})
    expect(all.repositories).toEqual(['example.com/o/other', 'example.com/o/r'])
    expect(ids(all)).toEqual(['example.com/o/r 1-1', 'example.com/o/r 2-1', 'example.com/o/other 1-1'])
    expect(rules(all)).toEqual(['early', 'elsewhere', 'late'])
    expect(all.findingOutcomes.runs).toEqual({ tracked: 3, untracked: 0 })
    expect(statsProblems(all)).toEqual([])
    expect(table(statsCsv(all, 'findings')).map(({ repository, rule }) => `${repository} ${rule}`)).toEqual([
      'example.com/o/r early', 'example.com/o/r late', 'example.com/o/other elsewhere',
    ])
    expect(statsSummary(all)[0]).toBe('3 finished reviews in 2 repositories.')

    const allPr1 = statsExport(db, { pr: 1, since: parseSince('2026-11-01T00:00Z') })
    expect(ids(allPr1)).toEqual(['example.com/o/other 1-1'])
    expect(statsSummary(allPr1)[0]).toBe('1 finished review in 1 repository (PR #1, finished since 2026-11-01T00:00:00.000Z).')
  })

  it('measures findings and accepted findings per 1k input tokens by level and stage', () => {
    /** A stored review whose findings record the stages that raised them. */
    const record = (run: Run, findings: [Finding, FindingStage[] | undefined, ('confirmed' | 'disputed')?][]) => saveReviewRecord(db, run.key, {
      review: {
        verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
        findings: findings.map(([{ evidence, ...f }, stages, outcome]) => ({
          ...f, evidence: { kind: 'claim', text: evidence },
          ...(stages ? { sourceStages: stages } : {}),
          ...(outcome ? { verification: { model: 'haiku', outcome } } : {}),
        })),
      } as unknown as Review,
    })
    const old = start({ pr: 7 })
    addFinding(db, repo, old.id, input({ rule: 'old' }))
    finish(old, { track: false })

    const first = start({ config })
    const gap = addFinding(db, repo, first.id, input({ rule: 'gap', category: 'Test improvement' }))
    const noise = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'let x' }))
    const lead = addFinding(db, repo, first.id, input({ rule: 'lead', quote: 'retry()' }))
    const fixed = addFinding(db, repo, first.id, input({ rule: 'fixed', quote: 'save()' }))
    record(first, [[gap, ['plan', 'audit']], [noise, ['explain']], [lead, ['nearby'], 'confirmed'], [fixed, undefined]])
    saveUsageCollection(db, first.key, usage([
      { stage: 'plan', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(100, 10) },
      { stage: 'explain', agent: 'claude', model: 'sonnet', calls: 1, tokens: tokens(500, 10) },
      { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 2, tokens: tokens(1000, 10) },
      { stage: 'report', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(200, 10) },
    ]))
    finish(first)
    recordDecision(db, first, [gap.findingId], 'filed')
    recordDecision(db, first, [noise.findingId], 'dismissed', 'Intended.', 'decided')

    // A later run without usage stops raising one finding (resolved) and raises a new one; it is not measured.
    const second = start({ head: 'h2', base: 'h1', incremental: true, previous: first.id, config })
    const again = addFinding(db, repo, second.id, input({ rule: 'gap', category: 'Test improvement' }))
    const open = addFinding(db, repo, second.id, input({ rule: 'lead', quote: 'retry()' }))
    const late = addFinding(db, repo, second.id, input({ rule: 'late', quote: 'late()' }))
    record(second, [[again, ['plan', 'audit']], [open, ['nearby']], [late, ['execute']]])
    finish(second)

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs[1].findings!.items.map(({ rule, stages }) => [rule, stages])).toEqual([
      ['gap', ['plan', 'audit']], ['noise', ['explain']], ['lead', ['nearby']], ['fixed', []],
    ])
    const { runs, levels } = doc.stageYield!
    expect(runs).toEqual({ measured: 1, noUsage: 1, noStatuses: 1 })
    expect(levels).toHaveLength(1)
    const [{ level, total, stages }] = levels
    expect(level).toBe('standard')
    expect(total).toEqual({
      runs: 1, findings: 4, filed: 1, resolved: 1, accepted: 2, dismissed: 1, open: 1, confirmed: 1, disputed: 0,
      inputTokens: 19_800, acceptedPer1kInputTokens: 0.101,
      // Noise (explain) and the lead (nearby) had one stage each; neither was accepted. Every finding but the gap is Should fix.
      uniqueFindings: 2, uniqueAccepted: 0, blockers: 0, shouldFix: 3,
      elapsedMs: expect.any(Number),
      // Over attempts, each stage was begun once; no run start recorded setup, and stages stepped directly do no script work.
      timeMs: expect.any(Number), setupMs: null, scriptMs: null,
      // Execute and hand-off were skipped with a reason no kind names. Standard never has nearby: its skip isn't counted.
      skipped: { other: 2 },
    })
    const row = (stage: string) => stages.find((r) => r.stage === stage)
    // Execute, hand-off and finish have no tokens or findings, only their skips or their time.
    expect(stages.map(({ stage }) => stage)).toEqual(['plan', 'explain', 'nearby', 'audit', 'execute', 'report', 'handoff', 'finish', 'unattributed'])
    expect(row('execute')).toMatchObject({ runs: 0, findings: 0, inputTokens: null, elapsedMs: null, skipped: { other: 1 } })
    // A test gap counts under both the plan and the audit.
    expect(row('plan')).toMatchObject({ findings: 1, accepted: 1, filed: 1, inputTokens: 1_100, acceptedPer1kInputTokens: 0.9091, uniqueFindings: 0, uniqueAccepted: 0, skipped: {} })
    expect(row('plan')!.elapsedMs).toEqual(expect.any(Number))
    expect(row('audit')).toMatchObject({ findings: 1, accepted: 1, inputTokens: 11_000, acceptedPer1kInputTokens: 0.0909 })
    expect(row('explain')).toMatchObject({ findings: 1, accepted: 0, dismissed: 1, acceptedPer1kInputTokens: 0, uniqueFindings: 1, uniqueAccepted: 0, shouldFix: 1 })
    // No usage was attributed to nearby: its rate is unknown, not infinite.
    expect(row('nearby')).toMatchObject({ findings: 1, open: 1, confirmed: 1, inputTokens: null, acceptedPer1kInputTokens: null, uniqueFindings: 1, skipped: {} })
    expect(row('report')).toMatchObject({ runs: 1, findings: 0, inputTokens: 2_200, acceptedPer1kInputTokens: 0 })
    // Never guessed: a finding without recorded stages is unattributed, and has no tokens.
    expect(row('unattributed')).toMatchObject({ findings: 1, accepted: 1, resolved: 1, inputTokens: null, acceptedPer1kInputTokens: null, uniqueFindings: 0, elapsedMs: null })

    const csv = table(statsCsv(doc, 'findings'))
    expect(csv.filter(({ run }) => run === first.id).map(({ stages: s }) => s)).toEqual(['plan;audit', 'explain', 'nearby', ''])
    const summary = statsSummary(doc).join('\n')
    expect(summary).toContain('Accepted findings per 1k input tokens, over 1 run with usage and statuses (left out: 1 without usage, 1 without statuses)')
    expect(summary).toContain('LEVEL standard\tINPUT\tFINDINGS\tUNIQUE\tBLOCKER\tACCEPTED\tUNIQUE ACC\tDISMISSED\tOPEN\tPER 1K\tTIME\tSKIPPED')
    expect(summary).toContain('plan\t1.1k\t1\t0\t0\t1\t0\t0\t0\t0.909\t0m\t-')
    expect(summary).toContain('execute\tn/a\t0\t0\t0\t0\t0\t0\t0\tn/a\tn/a\tother 1')
    expect(summary).toContain('unattributed\tn/a\t1\t0\t0\t1\t0\t0\t0\tn/a\tn/a\t-')
    expect(summary).toContain('all stages\t19.8k\t4\t2\t0\t2\t0\t1\t1\t0.101\t0m\tother 2')
  })

  it('counts skips by kind of reason, leaves out a stage the level never has, and counts what one stage alone raised', () => {
    const walk = (run: Run, skips: Partial<Record<'execute' | 'nearby' | 'handoff', string>>) => {
      for (const stage of ['plan', 'explain', 'audit'] as const) {
        stageStep(db, run.key, 'begin', stage)
        stageStep(db, run.key, 'done', stage)
      }
      for (const stage of ['execute', 'nearby'] as const) {
        if (skips[stage]) stageStep(db, run.key, 'skip', stage, skips[stage])
        else { stageStep(db, run.key, 'begin', stage); stageStep(db, run.key, 'done', stage) }
      }
      stageStep(db, run.key, 'begin', 'report')
      stageStep(db, run.key, 'done', 'report')
      stageStep(db, run.key, 'skip', 'handoff', skips.handoff ?? SETTINGS_OFF)
      stageStep(db, run.key, 'begin', 'finish')
      stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
    }
    const measured = (run: Run) => saveUsageCollection(db, run.key, usage([{ stage: 'audit', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(1000, 10) }]))
    const deep = (pr: number, nearby: string) => {
      const run = start({ pr, level: 'deep', config })
      const blocker = addFinding(db, repo, run.id, input({ category: 'Blocker', quote: `b${pr}()` }))
      saveReviewRecord(db, run.key, {
        review: {
          verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
          findings: [{ ...blocker, evidence: { kind: 'claim', text: blocker.evidence }, sourceStages: ['execute'] }],
        } as unknown as Review,
      })
      measured(run)
      walk(run, { nearby })
      recordDecision(db, run, [blocker.findingId], 'filed')
    }
    deep(1, NEARBY_NO_LEADS)
    deep(2, 'review budget spent (~2k of 1k input tokens)')
    const standard = start({ pr: 3, level: 'standard', config, skip: { nearby: 'Standard: runs at Deep and Ultra' } })
    measured(standard)
    walk(standard, { execute: EXECUTE_NOT_NEEDED, nearby: 'Standard: runs at Deep and Ultra', handoff: 'headless Phase A' })

    const levels = new Map(statsExport(db, { repo }).stageYield!.levels.map(({ level, stages, total }) => [level, { total, row: (s: string) => stages.find((r) => r.stage === s) }]))
    const atDeep = levels.get('deep')!
    expect(atDeep.row('nearby')).toMatchObject({ skipped: { 'no-leads': 1, budget: 1 } })
    expect(atDeep.row('handoff')).toMatchObject({ skipped: { settings: 2 } })
    expect(atDeep.row('execute')).toMatchObject({ findings: 2, uniqueFindings: 2, uniqueAccepted: 2, blockers: 2, shouldFix: 0, skipped: {} })
    expect(atDeep.row('execute')!.elapsedMs).toEqual(expect.any(Number))
    expect(atDeep.total).toMatchObject({ uniqueFindings: 2, uniqueAccepted: 2, blockers: 2, skipped: { 'no-leads': 1, budget: 1, settings: 2 } })
    const atStandard = levels.get('standard')!
    expect(atStandard.row('execute')).toMatchObject({ skipped: { 'on-demand': 1 } })
    expect(atStandard.row('handoff')).toMatchObject({ skipped: { headless: 1 } })
    // Standard never has nearby: no row, and nothing counted.
    expect(atStandard.row('nearby')).toBeUndefined()
    expect(atStandard.total.skipped).toEqual({ 'on-demand': 1, headless: 1 })
  })

  it('exports what plan and audit produced, and sums it on their yield rows', () => {
    const outputs = (run: Run, stage: string, value: object) =>
      db.prepare("INSERT INTO stage_outputs (run, stage, outputs_json, recorded_at) VALUES (?, ?, ?, '2026-11-27T00:00:00Z')").run(run.key, stage, JSON.stringify(value))
    const measured = (run: Run) => saveUsageCollection(db, run.key, usage([{ stage: 'audit', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(1000, 10) }]))
    const one = start({ pr: 1, config })
    measured(one)
    finish(one)
    // These runs have no workspace, so done recorded unknown outputs: put known ones in their place.
    db.prepare('DELETE FROM stage_outputs').run()
    outputs(one, 'plan', { casesPlanned: 6, highRiskCases: 2 })
    outputs(one, 'audit', { casesMapped: 4, casesAssessed: 6, untestedHighRisk: 1, revertTests: { 'detects-change': 3, crashed: 1 } })
    const two = start({ pr: 2, config })
    measured(two)
    finish(two)
    db.prepare('DELETE FROM stage_outputs WHERE run = ?').run(two.key)
    // An audit from before the mapping line: its unknown counts are left out of the sums.
    outputs(two, 'audit', { casesMapped: null, casesAssessed: null, untestedHighRisk: 0, revertTests: null })
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs.map((run) => run.stageOutputs)).toEqual([
      { plan: { casesPlanned: 6, highRiskCases: 2 }, audit: { casesMapped: 4, casesAssessed: 6, untestedHighRisk: 1, revertTests: { 'detects-change': 3, crashed: 1 } } },
      { audit: { casesMapped: null, casesAssessed: null, untestedHighRisk: 0, revertTests: null } },
    ])
    const [{ stages }] = doc.stageYield!.levels
    expect(stages.find((r) => r.stage === 'plan')!.outputs).toEqual({ runs: 1, casesPlanned: 6, highRiskCases: 2 })
    expect(stages.find((r) => r.stage === 'audit')!.outputs).toEqual({
      runs: 2, casesMapped: 4, casesAssessed: 6, untestedHighRisk: 1, revertTests: { 'detects-change': 3, crashed: 1 },
      // Only the first run recorded these: the sums say so.
      known: { casesMapped: 1, casesAssessed: 1, revertTests: 1 },
    })
    expect(stages.find((r) => r.stage === 'report')!.outputs).toBeUndefined()
    const summary = statsSummary(doc).join('\n')
    expect(summary).toContain('plan produced, over 1 run: 6 cases planned (H: 2)')
    expect(summary).toContain('audit produced, over 2 runs: 4 of 6 cases mapped to a test in 1 run; 1 untested high-risk; revert check tests in 1 run: detects-change 3, crashed 1')
  })

  it('counts a finding dismissed and then removed from the final review, as the lifecycle records it', () => {
    const run = start({ config })
    const kept = addFinding(db, repo, run.id, input())
    const noise = addFinding(db, repo, run.id, input({ rule: 'noise', quote: 'let x' }))
    const review = (findings: Finding[]) => saveReviewRecord(db, run.key, {
      review: {
        verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
        findings: findings.map(({ evidence, ...f }) => ({ ...f, evidence: { kind: 'claim', text: evidence }, sourceStages: ['audit'] })),
      } as unknown as Review,
    })
    review([kept, noise])
    saveUsageCollection(db, run.key, usage([{ stage: 'audit', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(1000, 10) }]))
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
    // At finish the reviewer dismisses one, and the final review leaves it out.
    recordDecision(db, run, [noise.findingId], 'dismissed', 'Intended.', 'decided')
    db.prepare('DELETE FROM findings WHERE run = ? AND finding_id = ?').run(run.key, noise.findingId)
    review([kept])
    stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    // The lifecycle has it as new and dismissed.
    expect(doc.findingOutcomes.byRule).toEqual([
      { rule: 'noise', findings: 1, filed: 0, dismissed: 1, resolved: 0, unknown: 0, dismissedByKind: { contradicted: 0, decided: 1, 'not-worth-it': 0, unknown: 0 } },
      { rule: 'retry', findings: 1, filed: 0, dismissed: 0, resolved: 0, unknown: 0, dismissedByKind: { contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0 } },
    ])
    const [one] = doc.runs
    // The final review's findings stay as the review has them.
    expect(one.findings).toMatchObject({ total: 1, items: [{ findingId: kept.findingId }] })
    expect(one.outcomes).toEqual({ new: 2, stillThere: 0, resolved: 0, filed: 0, dismissed: 1 })
    expect(one.withdrawnFindings).toEqual([{
      findingId: noise.findingId, track: noise.findingId, rule: 'noise', status: 'new', decision: 'dismissed', reason: 'Intended.', dismissalKind: 'decided', models: [], stages: [],
    }])
    const [{ total, stages }] = doc.stageYield!.levels
    expect(total).toMatchObject({ findings: 2, dismissed: 1, open: 1, accepted: 0 })
    // Its stages went with the review record, so it counts as unattributed, never under a guessed stage.
    expect(stages.find((r) => r.stage === 'unattributed')).toMatchObject({ findings: 1, dismissed: 1, inputTokens: null })
    expect(stages.find((r) => r.stage === 'audit')).toMatchObject({ findings: 1, open: 1 })
    expect(table(statsCsv(doc, 'runs'))[0]).toMatchObject({ new: '2', dismissed: '1', findings: '1' })
  })

  it('counts dismissals by kind per rule and per model, and exports each finding\'s kind', () => {
    const run = start({ config })
    const a = addFinding(db, repo, run.id, input())
    const b = addFinding(db, repo, run.id, input({ rule: 'naming', quote: 'let x' }))
    const c = addFinding(db, repo, run.id, input({ rule: 'naming', quote: 'let y' }))
    const models: Record<string, string[]> = { [a.findingId]: ['claude/opus', 'codex/gpt'], [b.findingId]: ['claude/opus'], [c.findingId]: [] }
    saveReviewRecord(db, run.key, {
      review: {
        verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
        findings: [a, b, c].map(({ evidence, ...f }) => ({ ...f, evidence: { kind: 'claim', text: evidence }, sourceModels: models[f.findingId] })),
      } as unknown as Review,
    })
    finish(run)
    recordDecision(db, run, [a.findingId], 'dismissed', 'Retried in src/retry.ts:40.', 'contradicted')
    recordDecision(db, run, [b.findingId], 'dismissed', 'https://example.com/adr/7', 'decided')
    recordDecision(db, run, [c.findingId], 'dismissed', undefined, 'not-worth-it')
    // A dismissal recorded before kinds reads as unknown.
    db.prepare('UPDATE finding_status SET dismissal_kind = NULL WHERE finding_id = ?').run(c.findingId)

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    const byKind = (over: Record<string, number>) => ({ contradicted: 0, decided: 0, 'not-worth-it': 0, unknown: 0, ...over })
    expect(doc.findingOutcomes.byRule.map(({ rule, dismissed, dismissedByKind }) => [rule, dismissed, dismissedByKind])).toEqual([
      ['naming', 2, byKind({ decided: 1, unknown: 1 })],
      ['retry', 1, byKind({ contradicted: 1 })],
    ])
    expect(doc.findingOutcomes.byModel.map(({ model, dismissed, dismissedByKind }) => [model, dismissed, dismissedByKind])).toEqual([
      ['claude/opus', 2, byKind({ contradicted: 1, decided: 1 })],
      ['codex/gpt', 1, byKind({ contradicted: 1 })],
      ['unknown', 1, byKind({ unknown: 1 })],
    ])
    expect(doc.runs[0].findings!.items.map(({ dismissalKind }) => dismissalKind)).toEqual(['contradicted', 'decided', 'unknown'])
    expect(table(statsCsv(doc, 'findings')).map(({ dismissal_kind }) => dismissal_kind)).toEqual(['contradicted', 'decided', 'unknown'])
    // Columns added later go at the end: the dismissal kind, then the lifecycle track (#167).
    expect(CSV_COLUMNS.findings.slice(-2)).toEqual(['dismissal_kind', 'track'])
    const summary = statsSummary(doc)
    expect(summary).toContain('RULE\tFINDINGS\tFILED\tDISMISSED\tRESOLVED\tUNKNOWN\tCONTRADICTED\tDECIDED\tNOT WORTH IT\tUNTYPED')
    expect(summary).toContain('naming\t2\t0\t2\t0\t0\t0\t1\t0\t1')
    expect(summary).toContain('claude/opus\t2\t0\t2\t0\t0\t1\t1\t0\t0')
    // An export written before kinds still validates.
    const older = structuredClone(doc) as unknown as { findingOutcomes: { byRule: Record<string, unknown>[] }; runs: { findings: { items: Record<string, unknown>[] } }[] }
    for (const row of older.findingOutcomes.byRule) delete row.dismissedByKind
    for (const item of older.runs[0].findings.items) delete item.dismissalKind
    expect(statsProblems(older)).toEqual([])
    expect(statsProblems({ ...doc, runs: [{ ...doc.runs[0], findings: { ...doc.runs[0].findings, items: [{ ...doc.runs[0].findings!.items[0], dismissalKind: 'bogus' }] } }] })).not.toEqual([])
  })

  it('suggests non-findings entries for a point dismissed on two PRs, after the outcome counts', () => {
    for (const pr of [42, 43]) {
      const run = start({ pr, config })
      const saved = addFinding(db, repo, run.id, input())
      finish(run)
      recordDecision(db, run, [saved.findingId], 'dismissed', `Retried in src/retry.ts:${pr}.`, 'contradicted')
    }
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.nonFindingSuggestions).toMatchObject([{ rule: 'retry', heading: 'retry: `task.save()`', dismissals: [{ pr: 42 }, { pr: 43 }] }])
    const summary = statsSummary(doc)
    const at = summary.indexOf('Suggested non-findings: the same point dismissed as contradicted or decided on two or more PRs. If one holds, add it to .reviewkit/org/non-findings.md.')
    expect(at).toBeGreaterThan(summary.findIndex((line) => line.startsWith('CONTRADICTED, DECIDED')))
    expect(summary[at + 2]).toBe(doc.nonFindingSuggestions![0].entry)
    expect(statsSummary(statsExport(db, { repo, pr: 42 })).join('\n')).not.toContain('Suggested non-findings')
    expect(statsExport(db, { repo }, { nonFindingHeadings: ['retry: `task.save()`'] }).nonFindingSuggestions).toEqual([])
    expect(statsSummary(statsExport(db, {})).join('\n')).toContain('In example.com/o/r:\n\n## retry: `task.save()`')
    // An export written before suggestions still validates.
    const { nonFindingSuggestions: _suggestions, ...older } = doc
    expect(statsProblems(older)).toEqual([])
    expect(statsProblems({ ...doc, nonFindingSuggestions: [{ ...doc.nonFindingSuggestions![0], dismissals: [] }] })).not.toEqual([])
  })

  it('counts a deeper review after Lite as an escalation, and its Blockers and Should fixes on Lite’s lines as misses', () => {
    const routed = { source: 'automatic', automatic: 'lite', reason: '2 separate diff locations' } as const
    const covered: [number, number][] = [[3, 4]]
    const lite = start({ level: 'lite', config: { ...config, routing: routed, coverage: [{ path: 'src/task.ts', lines: covered }] } })
    finish(lite)
    saveReviewRecord(db, lite.key, {
      review: { verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } }, findings: [] } as unknown as Review,
      title: 'Save task', prose: { header: 'The retry path changed shape; rerun with --standard.' }, stageNotes: [], scopeUnknown: false,
    })
    const deeper = start({
      level: 'standard',
      config: { ...config, routing: { ...routed, source: 'override' }, escalates: { run: lite.id, head: 'h1', covered: [{ path: 'src/task.ts', lines: covered }] } },
    })
    addFinding(db, repo, deeper.id, input({ category: 'Should fix', startLine: 4, endLine: 4 }))
    addFinding(db, repo, deeper.id, input({ category: 'Test improvement', rule: 'test', quote: 'task', startLine: 3, endLine: 3 }))
    addFinding(db, repo, deeper.id, input({ category: 'Blocker', rule: 'elsewhere', path: 'src/other.ts', startLine: 3, endLine: 3 }))
    finish(deeper)
    // An older run, from before routing was recorded, loads and is left out.
    finish(start({ pr: 8, head: 'h9', config }))

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs.map((r) => [r.id, r.routing?.source ?? null, r.liteSuggestion, r.escalates?.misses ?? null])).toEqual([
      [lite.id, 'automatic', 'The retry path changed shape; rerun with --standard.', null],
      [deeper.id, 'override', null, 1],
      ['8-1', null, null, null],
    ])
    expect(doc.lite).toMatchObject({
      runs: { recorded: 2, unrecorded: 1 },
      routed: { total: 1, lite: 1, standard: 0 },
      overridden: { total: 1, lite: 0, standard: 1 },
      liteRuns: { total: 1, suggested: 1 },
      escalations: {
        total: 1, suggested: 1, sameHead: 1, misses: 1,
        onCovered: { Blocker: 0, 'Should fix': 1, 'Test improvement': 1, 'Follow-up': 0 },
        items: [{ lite: lite.id, run: deeper.id, level: 'standard', sameHead: true, suggested: true, misses: 1 }],
      },
    })
    expect(table(statsCsv(doc, 'runs')).map((row) => [row.routing, row.automatic_level, row.lite_suggested, row.escalates, row.lite_misses])).toEqual([
      ['automatic', 'lite', 'true', '', ''],
      ['override', 'lite', '', lite.id, '1'],
      ['', '', '', '', ''],
    ])
    const summary = statsSummary(doc).join('\n')
    expect(summary).toContain('Routing, over 2 reviews that recorded it (left out: 1 older):')
    expect(summary).toContain('  routed: lite 1 (100%), standard 0 (0%), deep 0 (0%), ultra 0 (0%)')
    expect(summary).toContain('Lite reviews: 1, 1 suggesting a deeper level. Followed by a full, deeper review: 1 (1 suggested by Lite, 1 on the same head).')
    expect(summary).toContain('Lite misses (Blocker or Should fix): 1.')
    // Documents from before the lite block still validate.
    const { lite: _lite, ...older } = doc
    expect(statsProblems({ ...older, runs: older.runs.map(({ routing: _r, liteSuggestion: _s, escalates: _e, ...run }) => run) })).toEqual([])
  })

  it('exports fast-approval outcomes and only counts misses on ready Lite coverage', () => {
    const routing = { source: 'automatic', automatic: 'lite', reason: '1 separate diff location' } as const
    const fastApproval = { sourceLines: [], testLines: [], removedBehaviour: false, riskySignal: false, incomplete: false }
    const readyCovered = [{ path: 'src/task.ts', lines: [[3, 3] as [number, number]] }]
    const covered = [{ path: 'src/task.ts', lines: [[3, 4] as [number, number]] }]
    const older = '2026-11-20T10:00:00.000Z'
    const lite = (outcome: FastApproval, started: Partial<StartRun> = {}) => {
      const run = start({ level: 'lite', config: { ...config, fastApproval, routing }, ...started })
      saveReviewRecord(db, run.key, {
        review: { verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' }, fastApproval: outcome }, findings: [] } as unknown as Review,
        title: 'Save task', prose: {}, stageNotes: [], scopeUnknown: false,
      })
      return run
    }
    const ready = lite({ outcome: 'ready', reasons: [] })
    finish(ready, { finishedAt: older })
    const closerLook = lite({ outcome: 'closer-look', reasons: ['unchecked-claim'] }, { head: 'h2' })
    finish(closerLook, { finishedAt: older })
    const override = lite({ outcome: 'ready', reasons: [] }, {
      pr: 43, config: { ...config, fastApproval, routing: { ...routing, source: 'override' } },
    })
    finish(override, { finishedAt: older })

    const deeper = start({
      head: 'h2', level: 'standard',
      config: {
        ...config, routing: { ...routing, source: 'override' },
        escalates: { run: closerLook.id, head: 'h2', covered, readyCovered },
      },
    })
    addFinding(db, repo, deeper.id, input({ startLine: 3, endLine: 3 }))
    addFinding(db, repo, deeper.id, input({ category: 'Blocker', rule: 'other', startLine: 4, endLine: 4 }))
    finish(deeper)

    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs.find(({ id }) => id === closerLook.id)?.liteSuggestion).toContain('`--standard`')
    expect(doc.runs.find(({ id }) => id === override.id)?.fastApproval).toBeNull()
    expect(doc.runs.find(({ id }) => id === deeper.id)?.escalates).toMatchObject({ misses: 2, readyMisses: 1 })
    expect(doc.lite?.fastApproval).toEqual({ ready: 1, closerLook: 1, readyEscalations: 1, readyMisses: 1 })
    expect(statsSummary(doc).join('\n')).toContain('Lite misses after a ready verdict: 1 across 1 deeper review.')
    expect(table(statsCsv(doc, 'runs')).map(({ fast_approval, fast_approval_ready_misses }) =>
      [fast_approval, fast_approval_ready_misses])).toEqual([['ready', ''], ['closer-look', ''], ['', ''], ['', '1']])

    const recent = statsExport(db, { repo, since: '2026-11-20T11:00:00.000Z' })
    expect(recent.runs).toHaveLength(1)
    expect(recent.lite?.fastApproval).toEqual({ ready: 0, closerLook: 0, readyEscalations: 1, readyMisses: 1 })
  })

  it('leaves out runs that have not finished', () => {
    start()
    expect(statsExport(db, { repo }).runs).toEqual([])
  })

  it('rejects documents that break the schema', () => {
    const doc = statsExport(db, { repo })
    expect(statsProblems({ ...doc, version: 2 })).not.toEqual([])
    expect(statsProblems({ ...doc, runs: [{ id: '1-1' }] })).not.toEqual([])
  })
})

describe('stats CSV cells', () => {
  it('quotes RFC 4180 specials, keeps empty for null and defuses formulas', () => {
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell(0)).toBe('0')
    expect(csvCell(false)).toBe('false')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('two\nlines')).toBe('"two\nlines"')
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`)
    expect(csvCell('-1 + 2')).toBe("'-1 + 2")
    expect(csvCell('@sum')).toBe("'@sum")
  })
})

describe('--since', () => {
  it('reads a date as midnight UTC and a time as given', () => {
    expect(parseSince('2026-11-01')).toBe('2026-11-01T00:00:00.000Z')
    expect(parseSince('2026-11-01T09:30:00+02:00')).toBe('2026-11-01T07:30:00.000Z')
    expect(parseSince('2026-02-30')).toBeUndefined()
    expect(parseSince('yesterday')).toBeUndefined()
    expect(parseSince('1700000000')).toBeUndefined()
  })
})
