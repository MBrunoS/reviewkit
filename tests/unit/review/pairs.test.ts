// compare --pairs (#149, step 4): heads reviewed twice, paired by what they vary, and added up.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Review } from '../../../scripts/review/check-review'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { addFinding, type FindingInput, type FindingStage } from '../../../scripts/review/findings'
import { saveUsageCollection } from '../../../scripts/review/history'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { pairsText, runPairs } from '../../../scripts/review/pairs'
import { stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { type Run, type RunConfig } from '../../../scripts/review/run-records'
import { saveReview } from './record'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { NEARBY_NO_LEADS } from '../../../scripts/review/skip-reasons'
import { statsExport, tokens as formatTokens } from '../../../scripts/review/stats-export'
import type { Stage } from '../../../scripts/review/runs'
import type { UsageCollection } from '../../../scripts/review/usage'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-pairs-'))
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const config = (stages: Partial<RunConfig['stages']> = {}): RunConfig => ({
  schema: 1, version: '0.2.0', host: 'claude', diffBytes: 1200, subagents: true,
  stages: { ...DEFAULT_SETTINGS.stages, ...stages }, models: DEFAULT_SETTINGS.models,
})
const start = (over: Partial<StartRun>): Run => {
  const result = startRun(db, { repo, pr: 42, root: '/repo', base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, config: config(), ...over })
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}
const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})
const usage = (rows: [string, number][]): UsageCollection => {
  const items = rows.map(([stage, n]) => ({ stage, agent: 'claude', model: 'claude-test', calls: 1, tokens: { input: n, cacheWrite: 0, cacheRead: 0, output: 1 } }))
  const total = { calls: items.length, tokens: { input: rows.reduce((s, [, n]) => s + n, 0), cacheWrite: 0, cacheRead: 0, output: items.length } }
  return {
    schema: 1, collectedAt: '2026-11-10T12:00:00.000Z', phase: 'closeout',
    summary: { pr: 42, start: '2026-11-10T10:00:00.000Z', sessions: { claude: 1, codex: 0 }, rows: items, total },
    gaps: [],
  } as unknown as UsageCollection
}

/** A finished run with these findings (and their stages), usage by stage, and the stages it skipped. */
function review(over: Partial<StartRun>, findings: [FindingInput, FindingStage[]][], used: [string, number][] | null, skips: Partial<Record<Stage, string>> = {}): { run: Run; ids: string[] } {
  const run = start(over)
  const added = findings.map(([finding]) => addFinding(db, repo, run.id, finding))
  saveReview(db, run.key, {
    review: {
      verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
      findings: added.map(({ evidence, ...f }, i) => ({ ...f, evidence: { kind: 'claim', text: evidence }, sourceStages: findings[i][1] })),
    } as unknown as Review,
  })
  if (used) saveUsageCollection(db, run.key, usage(used))
  const level = over.level ?? 'standard'
  for (const stage of ['plan', 'explain', 'audit'] as const) {
    stageStep(db, run.key, 'begin', stage)
    stageStep(db, run.key, 'done', stage)
  }
  for (const stage of ['execute', 'nearby'] as const) {
    if (skips[stage] || (stage === 'nearby' && level === 'standard')) stageStep(db, run.key, 'skip', stage, skips[stage] ?? 'Standard: runs at Deep and Ultra')
    else { stageStep(db, run.key, 'begin', stage); stageStep(db, run.key, 'done', stage) }
  }
  stageStep(db, run.key, 'begin', 'report')
  stageStep(db, run.key, 'done', 'report')
  stageStep(db, run.key, 'skip', 'handoff', 'off')
  stageStep(db, run.key, 'begin', 'finish')
  stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
  return { run, ids: added.map(({ findingId }) => findingId) }
}

describe('runPairs', () => {
  it('pairs runs of one head by what they vary, and counts what only one of them found, per stage', () => {
    const gap = input({ rule: 'gap' })
    const lead = input({ rule: 'lead', path: 'src/caller.ts', quote: 'retry()' })
    // The same head at Deep, then at Standard: Deep's nearby found a lead Standard has no stage for.
    const deep = review({ level: 'deep' }, [[gap, ['audit']], [lead, ['nearby']]], [['audit', 1000], ['nearby', 600]])
    recordDecision(db, deep.run, [deep.ids[1]], 'filed')
    const standard = review({ level: 'standard' }, [[gap, ['audit']]], [['audit', 900]])
    // Another head at Deep, with nearby turned off and then on: on, it had no leads.
    review({ pr: 43, head: 'h2', level: 'deep', config: config({ nearby: false }) }, [], [['audit', 500]], { nearby: 'turned off in your reviewkit settings' })
    review({ pr: 43, head: 'h2', level: 'deep' }, [], [['audit', 500]], { nearby: NEARBY_NO_LEADS })
    // A head reviewed twice without usage for one run can't be paired. A head reviewed once isn't either.
    review({ pr: 44, head: 'h3' }, [], [['audit', 100]])
    review({ pr: 44, head: 'h3' }, [], null)
    review({ pr: 45, head: 'h4' }, [], [['audit', 100]])

    const result = runPairs(statsExport(db, { repo }).runs)
    expect(result).toMatchObject({ paired: 4, unmeasured: 1 })
    expect(result.pairs.map(({ varies, a, b }) => [varies, a.run, b.run])).toEqual([
      ['level standard→deep', standard.run.id, deep.run.id],
      ['nearby off→on', '43-1', '43-2'],
    ])
    const [levels, nearby] = result.pairs
    // Standard is A: the lead is what only Deep found, and it was filed.
    expect(levels).toMatchObject({
      a: { level: 'standard', inputTokens: 900, findings: 1, accepted: 0 },
      b: { level: 'deep', inputTokens: 1600, findings: 2, accepted: 1 },
      onlyA: { findings: 0, accepted: 0 }, onlyB: { findings: 1, accepted: 1 },
    })
    const stage = (name: string) => levels.stages.find((s) => s.stage === name)!
    expect(stage('nearby')).toMatchObject({
      a: { state: 'skipped: other', inputTokens: 0, findings: 0, onlyHere: 0, elapsedMs: 0 },
      b: { state: 'done', inputTokens: 600, findings: 1, onlyHere: 1, onlyHereAccepted: 1 },
    })
    expect(stage('audit')).toMatchObject({ a: { inputTokens: 900, findings: 1, onlyHere: 0 }, b: { inputTokens: 1000, findings: 1, onlyHere: 0 } })
    expect(nearby.stages.find((s) => s.stage === 'nearby')).toMatchObject({ a: { state: 'skipped: settings' }, b: { state: 'skipped: no-leads' } })

    expect(result.byVariation.map(({ varies, pairs, onlyB }) => [varies, pairs, onlyB])).toEqual([
      ['level standard→deep', 1, { findings: 1, accepted: 1 }],
      ['nearby off→on', 1, { findings: 0, accepted: 0 }],
    ])
    expect(result.byVariation[1].stages.find((s) => s.stage === 'nearby')).toMatchObject({ a: { skipped: 1 }, b: { skipped: 1 } })

    const text = pairsText(result, formatTokens).join('\n')
    expect(text).toContain('2 pairs over 4 measured runs of heads reviewed more than once; 1 head left out for missing usage or statuses.')
    expect(text).toContain('level standard→deep: 1 pair')
    expect(text).toContain('only A 0 (0) · only B 1 (1)')
    expect(text).toContain('  nearby\t0\t600\t0m\t0m\t0\t1\t0 (0)\t1 (1)\t1\t0')
    expect(text).toContain(`  ${standard.run.id} vs ${deep.run.id} (PR #42 at h1)`)
  })

  it('counts a finding accepted when a later head filed it, as stage yield does, and a setting one run lacks as off', () => {
    const lead = input({ rule: 'lead', path: 'src/caller.ts', quote: 'retry()' })
    const standard = review({ level: 'standard' }, [], [['audit', 900]])
    const deep = review({ level: 'deep' }, [[lead, ['nearby']]], [['audit', 1000], ['nearby', 600]])
    // The next push carries the lead forward, and it is filed there, not at h1.
    const next = review({ head: 'h2', base: 'h1', level: 'deep', incremental: true, previous: deep.run.id }, [[lead, ['nearby']]], [['audit', 100]])
    recordDecision(db, next.run, [next.ids[0]], 'filed')
    // A head reviewed by a version without the nearby setting, then by one that has it off: a repeat.
    const old = config()
    delete (old.stages as Record<string, unknown>).nearby
    review({ pr: 43, head: 'h5', level: 'deep', config: old }, [], [['audit', 1]])
    review({ pr: 43, head: 'h5', level: 'deep', config: config({ nearby: false }) }, [], [['audit', 1]])
    const result = runPairs(statsExport(db, { repo }).runs)
    const levels = result.pairs.find((p) => p.a.run === standard.run.id)!
    expect(levels).toMatchObject({ varies: 'level standard→deep', onlyB: { findings: 1, accepted: 1 }, b: { accepted: 1 } })
    expect(result.pairs.find((p) => p.target === 'pr-43')!.varies).toBe('repeat')
  })

  it('pairs every two runs of a head reviewed three times', () => {
    for (const level of ['standard', 'deep', 'ultra']) review({ level }, [], [['audit', 10]])
    const result = runPairs(statsExport(db, { repo }).runs)
    expect(result.paired).toBe(3)
    expect(result.pairs.map((p) => p.varies)).toEqual(['level deep→ultra', 'level standard→deep', 'level standard→ultra'])
  })

  it('says how to get pairs when there are none', () => {
    review({ pr: 45, head: 'h4' }, [], [['audit', 100]])
    expect(pairsText(runPairs(statsExport(db, { repo }).runs), formatTokens)).toEqual([
      'No head was reviewed twice by measured runs. Review a head again at another level, or with a stage turned on or off, then finish both runs.',
    ])
  })
})
