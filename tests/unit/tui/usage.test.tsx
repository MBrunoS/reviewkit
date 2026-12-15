// The Usage screen (#154, #167) over a seeded state database, rendered with ink-testing-library at
// 100×30, 60×20 and 40×10: tokens per level and stage, runs by outcome, what became of the
// findings, the stage yield, rule and model outcomes, stage failures and skips, Lite's routing
// and misses, each against what `status --verbose` and `--json` give for the same database;
// a database of older runs without the measurements; `u` from the other screens and the
// palette, `c`/`C`, and `u` still undoing in settings.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import type { Review } from '../../../scripts/review/check-review'
import { addFinding, type Finding, type FindingInput } from '../../../scripts/review/findings'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { repoKey } from '../../../scripts/review/repo'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { BUDGET_SPENT, EXECUTE_NOT_NEEDED, NEARBY_NO_LEADS, SETTINGS_OFF, TURNED_OFF } from '../../../scripts/review/skip-reasons'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { saveReviewRecord, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { statsExport, statsSummary } from '../../../scripts/review/stats-export'
import { cancelRun, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { saveUsageCollection } from '../../../scripts/review/history'
import type { UsageRow } from '../../../scripts/review/attribution'
import type { UsageCollection } from '../../../scripts/review/usage'
import { App, type Size } from '../../../scripts/tui/app'
import { openSetup } from '../../../scripts/tui/setup'
import { openSource, type ReviewSource } from '../../../scripts/tui/source'
import { USAGE_MORE, USAGE_READING, USAGE_TABS } from '../../../scripts/tui/screens/Usage'
import { fixtureSource, codeReview } from './fixtures'
import { useEnv } from './git-seed'
import { makeRepo } from './seed'

const KEY = { escape: '\u001B', enter: '\r', ctrlP: '\u0010', right: '\u001B[C' }
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

let dir: string
let root: string
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-usage-'))
  root = makeRepo(join(dir, 'repo'))
  restore = useEnv({ REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config') })
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

const config: RunConfig = {
  schema: 1, version: 'test', host: 'claude', diffBytes: 1200, subagents: true,
  stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models, budget: { tokens: null, limits: DEFAULT_SETTINGS.budget.limits, headless: DEFAULT_SETTINGS.budget.headless },
}

const tokens = (input: number, output: number) => ({ input, cacheWrite: 0, cacheRead: input * 10, output })
const usage = (rows: UsageRow[]): UsageCollection => {
  const total = { calls: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } }
  for (const row of rows) {
    total.calls += row.calls
    for (const key of ['input', 'cacheWrite', 'cacheRead', 'output'] as const) total.tokens[key] += row.tokens[key]
  }
  return { schema: 1, collectedAt: '2026-11-10T12:00:00.000Z', phase: 'closeout', summary: { pr: 1, start: '2026-11-10T10:00:00.000Z', sessions: { claude: 1, codex: 0 }, rows, total }, gaps: [] }
}
const input = (over: Partial<FindingInput> = {}): FindingInput => ({
  category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 4, quote: 'task.save()',
  rule: 'retry', evidence: 'Verify that retries do not create extra tasks.', ...over,
})

/**
 * This repository's reviews: a deep and two standard runs with usage records, a lite run
 * without one, a cancelled run, a run still going; findings filed, dismissed, resolved and open.
 * With `more`, also PR 6: a routed Lite run that suggested a deeper level, then the standard run
 * it was escalated to, with a Should fix on a line Lite covered raised by the audit, a usage
 * record, its execute left failed and a budget skip; and PR 7, with no reason for its failure.
 */
function seed({ more = false }: { more?: boolean } = {}) {
  const db: Db = openDb(process.env.REVIEWKIT_STATE_DB!)
  try {
    const repo = ensureRepo(db, repoKey(root))
    const start = (over: Partial<StartRun> = {}): Run => {
      const result = startRun(db, { repo, pr: 1, root, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, config, ...over })
      if (!('started' in result)) throw new Error('expected a new run')
      return result.started
    }
    const finish = (run: Run) => {
      for (const stage of ['plan', 'explain', 'audit'] as const) {
        stageStep(db, run.key, 'begin', stage)
        stageStep(db, run.key, 'done', stage)
      }
      stageStep(db, run.key, 'skip', 'execute', EXECUTE_NOT_NEEDED)
      stageStep(db, run.key, 'skip', 'nearby', NEARBY_NO_LEADS)
      stageStep(db, run.key, 'begin', 'report')
      stageStep(db, run.key, 'done', 'report')
      stageStep(db, run.key, 'skip', 'handoff', SETTINGS_OFF)
      stageStep(db, run.key, 'begin', 'finish')
      stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
    }

    const first = start({ pr: 1 })
    saveUsageCollection(db, first.key, usage([
      { stage: 'setup', agent: 'claude', model: 'claude-test', calls: 2, tokens: tokens(10_000, 100) },
      { stage: 'plan', agent: 'claude', model: 'claude-test', calls: 3, tokens: tokens(20_000, 200) },
      { stage: 'audit', agent: 'codex', model: 'codex-test', calls: 6, tokens: tokens(90_000, 900) },
    ]))
    const filed = addFinding(db, repo, first.id, input({ rule: 'filed', quote: 'a()' }))
    const contradicted = addFinding(db, repo, first.id, input({ rule: 'noise', quote: 'b()' }))
    addFinding(db, repo, first.id, input({ rule: 'fixed', quote: 'c()' }))
    addFinding(db, repo, first.id, input({ rule: 'open', quote: 'd()' }))
    finish(first)
    recordDecision(db, first, [filed.findingId], 'filed')
    recordDecision(db, first, [contradicted.findingId], 'dismissed', 'See src/task.ts:3.', 'contradicted')

    // The next head no longer raises `fixed` nor `filed`: both resolved, `filed` filed too.
    const second = start({ pr: 1, head: 'h2', base: 'h1', incremental: true, previous: first.id })
    saveUsageCollection(db, second.key, usage([
      { stage: 'plan', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(5_000, 50) },
      { stage: 'audit', agent: 'codex', model: 'codex-test', calls: 2, tokens: tokens(30_000, 300) },
    ]))
    addFinding(db, repo, second.id, input({ rule: 'noise', quote: 'b()' }))
    addFinding(db, repo, second.id, input({ rule: 'open', quote: 'd()' }))
    finish(second)

    const deep = start({ pr: 2, level: 'deep' })
    saveUsageCollection(db, deep.key, usage([
      { stage: 'setup', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(20_000, 10) },
      { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 9, tokens: tokens(100_000, 1000) },
    ]))
    finish(deep)
    finish(start({ pr: 3, level: 'lite' }))
    cancelRun(db, start({ pr: 4 }).key)
    start({ pr: 5, level: 'deep' })
    if (!more) return

    const routed = { source: 'automatic', automatic: 'lite', reason: '2 separate diff locations' } as const
    const covered = [{ path: 'src/task.ts', lines: [[3, 4]] as [number, number][] }]
    const lite = start({ pr: 6, level: 'lite', config: { ...config, routing: routed, coverage: covered } })
    finish(lite)
    saveReviewRecord(db, lite.key, {
      review: { verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } }, findings: [] } as unknown as Review,
      title: 'Save task', prose: { header: 'The retry path changed shape; rerun with --standard.' }, stageNotes: [], scopeUnknown: false,
    })
    const deeper = start({ pr: 6, config: { ...config, routing: { ...routed, source: 'override' }, escalates: { run: lite.id, head: 'h1', covered } } })
    const missed = addFinding(db, repo, deeper.id, input({ rule: 'retry', quote: 'e()', startLine: 4, endLine: 4 }))
    saveReviewRecord(db, deeper.key, {
      review: {
        verdict: { producedBy: { tool: 'reviewkit', version: '0.2.0' } },
        findings: [missed].map(({ evidence, ...f }: Finding) => ({ ...f, evidence: { kind: 'claim', text: evidence }, sourceStages: ['audit'] })),
      } as unknown as Review,
    })
    saveUsageCollection(db, deeper.key, usage([
      { stage: 'plan', agent: 'claude', model: 'claude-test', calls: 2, tokens: tokens(4_000, 40) },
      { stage: 'audit', agent: 'claude', model: 'claude-test', calls: 4, tokens: tokens(16_000, 160) },
    ]))
    finish(deeper)
    recordDecision(db, deeper, [missed.findingId], 'filed')
    db.prepare("UPDATE stages SET state = 'failed', reason = 'the app did not start' WHERE run = ? AND stage = 'execute'").run(deeper.key)
    db.prepare('UPDATE stages SET reason = ? WHERE run = ? AND stage = \'handoff\'').run(`${BUDGET_SPENT} at 412k`, deeper.key)
    const quiet = start({ pr: 7 })
    finish(quiet)
    db.prepare("UPDATE stages SET state = 'failed', reason = NULL WHERE run = ? AND stage = 'execute'").run(quiet.key)
  } finally {
    db.close()
  }
}

/**
 * Older reviews, from before the measurements: two finished runs with findings but no
 * finding statuses, usage record, routing or timing, one with its execute failed and no reason.
 */
function seedOld() {
  const db: Db = openDb(process.env.REVIEWKIT_STATE_DB!)
  try {
    const repo = ensureRepo(db, repoKey(root))
    for (const pr of [1, 2]) {
      const result = startRun(db, { repo, pr, root, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, config })
      if (!('started' in result)) throw new Error('expected a new run')
      const run = result.started
      addFinding(db, repo, run.id, input({ rule: 'retry', quote: `r${pr}()` }))
      for (const stage of ['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish'] as const) {
        if (stage === 'execute' || stage === 'nearby' || stage === 'handoff') {
          stageStep(db, run.key, 'skip', stage, TURNED_OFF)
          continue
        }
        stageStep(db, run.key, 'begin', stage)
        // No recordLifecycle at finish: as a version before finding statuses finished it.
        stageStep(db, run.key, 'done', stage)
      }
      if (pr === 2) db.prepare("UPDATE stages SET state = 'failed', reason = NULL WHERE run = ? AND stage = 'execute'").run(run.key)
      // Nor did it record when its stages started and ended.
      db.prepare('UPDATE stages SET started_at = NULL, ended_at = NULL WHERE run = ?').run(run.key)
    }
  } finally {
    db.close()
  }
}

/**
 * One routed Lite run that three full, deeper runs followed, all routed automatically,
 * so no review's level was overridden. The deepest has a sub-second recorded stage time.
 */
function seedEscalations() {
  const db: Db = openDb(process.env.REVIEWKIT_STATE_DB!)
  try {
    const repo = ensureRepo(db, repoKey(root))
    const walk = (over: Partial<StartRun>): Run => {
      const result = startRun(db, { repo, pr: 8, root, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, config, ...over })
      if (!('started' in result)) throw new Error('expected a new run')
      const run = result.started
      for (const stage of ['plan', 'explain', 'audit'] as const) {
        stageStep(db, run.key, 'begin', stage)
        stageStep(db, run.key, 'done', stage)
      }
      stageStep(db, run.key, 'skip', 'execute', EXECUTE_NOT_NEEDED)
      stageStep(db, run.key, 'skip', 'nearby', NEARBY_NO_LEADS)
      stageStep(db, run.key, 'begin', 'report')
      stageStep(db, run.key, 'done', 'report')
      stageStep(db, run.key, 'skip', 'handoff', SETTINGS_OFF)
      stageStep(db, run.key, 'begin', 'finish')
      stageStep(db, run.key, 'done', 'finish', undefined, { beforeDone: (current) => recordLifecycle(db, current) })
      return run
    }
    const covered = [{ path: 'src/task.ts', lines: [[3, 4]] as [number, number][] }]
    const lite = walk({ level: 'lite', config: { ...config, routing: { source: 'automatic', automatic: 'lite', reason: '2 separate diff locations' }, coverage: covered } })
    for (const level of ['standard', 'deep', 'standard'] as const) {
      const deeper = walk({ level, config: { ...config, routing: { source: 'automatic', automatic: level, reason: 'risk path' }, escalates: { run: lite.id, head: 'h1', covered } } })
      saveUsageCollection(db, deeper.key, usage([{ stage: 'plan', agent: 'claude', model: 'claude-test', calls: 1, tokens: tokens(1_000, 10) }]))
      db.prepare("UPDATE stages SET started_at = '2026-11-10T10:00:00.000Z', ended_at = '2026-11-10T10:00:00.400Z' WHERE run = ? AND stage = 'plan'").run(deeper.key)
    }
  } finally {
    db.close()
  }
}

/** The stats export of this repository, as `status --json` writes it, and the lines `status --verbose` prints. */
function exported() {
  const db: Db = openDb(process.env.REVIEWKIT_STATE_DB!)
  try {
    const doc = statsExport(db, { repo: ensureRepo(db, repoKey(root)) })
    return { doc, summary: statsSummary(doc) }
  } finally {
    db.close()
  }
}

function open(size: Size, { source, copied = [], initial = false, home = false }: { source?: ReviewSource; copied?: string[]; initial?: boolean; home?: boolean } = {}) {
  const from = source ?? openSource(root)
  const app = render(<App source={from} setup={openSetup(root)} home={home} initial={initial ? { pr: from.recent()[0].pr, run: from.recent()[0].id } : undefined} size={size} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
      // A tab from the stats export reads it after its first frame.
      for (let tries = 0; frame().includes(USAGE_READING) && tries < 100; tries++) await settle(20)
    }
    return frame()
  }
  return { app, frame, press, close: () => { app.unmount(); from.close() } }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]

describe.each(SIZES)('usage at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('opens on u from history and shows tokens, runs and findings in tabs', async () => {
    seed()
    const { frame, press, close } = open(size)
    await settle()
    expect(frame()).toContain('last active first')
    const frames: Record<string, string> = { tokens: await press('u') }
    frames.runs = await press(KEY.right)
    frames.findings = await press('l')
    frames.help = await press('?')
    await press(KEY.escape)
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    expect(frames.tokens).toMatch(/Tokens\s+Runs\s+Findings/)
    // 3 measured runs; the lite run finished without a usage record.
    expect(frames.tokens).toContain('1 run without a usage record')
    // Every level: input plus cache reads (ten times the input here) over the 3 measured runs.
    expect(frames.tokens).toMatch(/Every level\s+3\.02M/)
    if (size.rows >= 24) {
      // Levels lite → standard → deep, not by name; lite has no usage record.
      expect(frames.tokens).toMatch(/Lite\s+-\s+1 run, unmeasured/)
      expect(frames.tokens.indexOf('Lite')).toBeLessThan(frames.tokens.indexOf('Standard'))
      expect(frames.tokens.indexOf('Standard')).toBeLessThan(frames.tokens.indexOf('Deep'))
    }
    expect(frames.runs).toMatch(/Every run\s+6/)
    expect(frames.runs).toMatch(/Finished\s+4/)
    expect(frames.runs).toMatch(/Still going\s+1/)
    expect(frames.runs).toMatch(/cancelled\s+1/)
    expect(frames.findings).toMatch(/Filed\s+1/)
    expect(frames.findings).toMatch(/contradicted\s+1/)
    expect(frames.findings).toMatch(/Resolved\s+2/)
    expect(frames.findings).toMatch(/Open\s+1/)
    expect(frames.findings).toContain('Resolved overlaps filed and dismissed')
    if (size.rows >= 24) expect(frames.tokens).toContain(USAGE_MORE.slice(0, 40))
    expect(frames.help).toContain('Keys: Usage')
    expect(frames.help).toMatch(/c\s+copy the selected row/)
    close()
  })
})

describe.each(SIZES)('usage, the yield, rules, stages and Lite tabs at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('shows the yield, rules, stages and Lite on 4–7 and the arrows', async () => {
    seed({ more: true })
    const { press, close } = open(size)
    await press('u')
    const frames: Record<string, string> = { yield: await press('4') }
    frames.rules = await press(KEY.right)
    frames.stages = await press('l')
    frames.lite = await press('7')
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    // Every tab fits the strip at both widths, the active one marked under it.
    for (const tab of USAGE_TABS) expect(frames.lite).toContain(tab)
    // The yield: per level, then per stage with findings or tokens.
    expect(frames.yield).toMatch(/Standard\s+0\.\d{3}/)
    // The Lite runs and PR 7 have no usage record; findings without a recorded stage have no tokens, so no rate.
    expect(frames.yield).toContain('Left out: 3 runs without a usage record')
    expect(frames.yield).toMatch(/unattributed\s+-/)
    // The selected row spelled out under the rows.
    expect(frames.yield).toMatch(/Standard: 0\.\d{3} accepted per 1k input tokens/)
    expect(frames.rules).toMatch(/By rule/)
    expect(frames.rules).toMatch(/noise\s+1\s+100%/)
    expect(frames.stages).toMatch(/execute\s+2\s+100%/)
    expect(frames.lite).toMatch(/Routed\s+1/)
    if (size.rows >= 24) expect(frames.lite).toMatch(/Lite misses\s+1/)
    // Past the last tab, back to the first.
    expect(await press(KEY.right)).toMatch(/Every level/)
    close()
  })
})

describe('usage, the yield, rules, stages and Lite tabs', () => {
  it('gives the numbers `status --verbose` and `--json` give for the same database', async () => {
    seed({ more: true })
    const { doc, summary } = exported()
    const copied: string[] = []
    const { press, close } = open({ columns: 100, rows: 30 }, { copied })
    await press('u', '4', 'C', '5', 'C', '6', 'C', '7', 'C')
    const [yields, rules, stages, lite] = copied
    const lines = (text: string) => text.split('\n')
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

    // Yield: each level's table in --verbose, row by row, where the row has tokens or findings.
    expect(lines(yields)[1]).toBe(`Accepted findings per 1k input tokens, over ${plural(doc.stageYield!.runs.measured, 'run')} with usage and statuses`)
    for (const { level, total } of doc.stageYield!.levels) {
      const header = summary.findIndex((line) => line.startsWith(`LEVEL ${level}\t`))
      const end = summary.findIndex((line, i) => i > header && !line.includes('\t'))
      const rows = summary.slice(header + 1, end < 0 ? undefined : end).map((line) => line.split('\t'))
      expect(rows.length).toBeGreaterThan(1)
      for (const [stage, inputTokens, findings, , , accepted, , dismissed, open, per1k] of rows) {
        if (inputTokens === 'n/a' && findings === '0') continue
        const label = stage === 'all stages' ? level[0].toUpperCase() + level.slice(1) : `  ${stage}`
        const rate = per1k === 'n/a' ? 'no rate' : `${per1k} accepted per 1k input tokens`
        expect(yields).toContain(`\n${label}: ${rate} · ${plural(Number(findings), 'finding')}: ${accepted} accepted, ${dismissed} dismissed, ${open} open · `)
      }
      expect(yields).toContain(`· ${plural(total.runs, 'run')}\n`)
    }

    // Rules: the RULE and MODEL tables, with dismissals by kind.
    expect(doc.findingOutcomes.byRule.length).toBeGreaterThan(0)
    for (const table of ['RULE', 'MODEL']) {
      const header = summary.findIndex((line) => line.startsWith(`${table}\t`))
      const end = summary.findIndex((line, i) => i > header && line === '')
      for (const [name, findings, filed, dismissed, resolved] of summary.slice(header + 1, end).map((line) => line.split('\t'))) {
        expect(rules).toContain(`\n  ${name}: ${plural(Number(findings), 'finding')} with statuses: ${filed} filed, ${dismissed} dismissed`)
        expect(rules).toMatch(new RegExp(`\\n  ${name}: [^\\n]*, ${resolved} resolved · dismissal rate ${Math.round(100 * Number(dismissed) / Number(findings))}%`))
      }
    }
    expect(rules).toContain('noise: 1 finding with statuses: 0 filed, 1 dismissed (contradicted 1), 0 resolved')

    // Stages: the stages --verbose says were left failed, of how many that ran; the skips --json records.
    const failedLine = summary.find((line) => line.startsWith('Stages left failed: '))!
    expect(failedLine).toBe('Stages left failed: execute 2 of 2 (100%)')
    for (const [, stage, failed, ran] of failedLine.matchAll(/(\w+) (\d+) of (\d+)/g)) {
      expect(stages).toContain(`\n${stage}: ran in ${plural(Number(ran), 'review')} · `)
      expect(stages).toContain(`\n  left failed: the app did not start (6-2); no reason recorded (7-1)`)
      expect(failed).toBe('2')
    }
    // Lite never has a hand-off: its runs' skips of it are left out, as stage yield leaves them.
    const handoffSkips = doc.runs.filter((run) => run.level !== 'lite' && run.stages.some((s) => s.stage === 'handoff' && s.state === 'skipped'))
    expect(handoffSkips).toHaveLength(5)
    expect(stages).toContain(`\nhandoff: ran in 0 reviews · ${handoffSkips.length} skipped\n`)
    expect(stages).toContain('\n  skipped: budget: review budget spent at 412k (6-2)\n')

    // Lite: the routing and misses --verbose prints.
    expect(summary).toContain('  routed: lite 1 (100%), standard 0 (0%), deep 0 (0%)')
    expect(lite).toMatch(/\nRouted: 1 \(50%\)\n {2}lite: 1 \(100%\)\n {2}standard: 0 \(0%\)\n/)
    expect(summary).toContain('Lite reviews: 1, 1 suggesting a deeper level. Followed by a full, deeper review: 1 (1 suggested by Lite, 1 on the same head).')
    expect(lite).toContain('\nLite reviews: 1\n  suggested deeper: 1 (100%)\n  followed deeper: 1 (100%) · 1 deeper review · 1 as suggested · 1 same head\n')
    expect(summary.join('\n')).toContain('Lite misses (Blocker or Should fix): 1.')
    expect(lite).toContain(`\n  Lite misses: ${doc.lite!.escalations.misses} · `)
    expect(lite).toContain('\n6-1 → 6-2: 1 miss · standard · same head · suggested by Lite · on covered lines: Blocker 0, Should fix 1, Test improvement 0, Follow-up 0\n')
    close()
  })

  it('copies a row of each: a stage’s yield, a rule, a stage left failed with its reasons, a Lite miss', async () => {
    seed({ more: true })
    const copied: string[] = []
    const { press, close } = open({ columns: 100, rows: 30 }, { copied })
    await press('u', '4')
    expect(await press('j', 'j', 'j', 'c')).toContain('copied audit (yield)')
    expect(copied.at(-1)).toMatch(/^Yield, standard, audit: 0\.\d{3} accepted per 1k input tokens · 1 finding: 1 accepted, 0 dismissed, 0 open · 1\.50M input · time (<1s|\d+s) · scripts not recorded · 3 runs\n$/)
    await press('5', 'j', 'j', 'c')
    expect(copied.at(-1)).toBe('Rule noise: 1 finding with statuses: 0 filed, 1 dismissed (contradicted 1), 0 resolved · dismissal rate 100%\n')
    await press('6', 'g')
    // Down to execute's failures.
    for (let i = 0; i < 20 && !copied.at(-1)!.startsWith('Stage execute, left failed'); i++) await press('j', 'c')
    expect(copied.at(-1)).toBe('Stage execute, left failed 2 of 2: the app did not start (6-2); no reason recorded (7-1)\n')
    await press('7', 'G', 'c')
    expect(copied.at(-1)).toMatch(/^Lite 6-1 followed by 6-2: 1 miss · standard · same head/)
    close()
  })

  it('says what older reviews didn’t record, never as zero', async () => {
    seedOld()
    const copied: string[] = []
    const { press, close } = open({ columns: 100, rows: 30 }, { copied })
    await press('u')
    const frames = { yield: await press('4'), rules: await press('5'), stages: await press('6'), lite: await press('7') }
    for (const [label, text] of Object.entries(frames)) {
      fits(text, { columns: 100, rows: 30 })
      expect(text).toMatchSnapshot(`older reviews ${label}`)
    }
    expect(frames.yield).toContain('Nothing measured yet')
    expect(frames.yield).toContain('Left out: 2 runs without finding statuses')
    // Their findings are unknown: counted, never a 0% dismissal rate.
    expect(frames.rules).toContain('2 older runs without statuses')
    // The count is every finding, unknown ones too: never `retry 0`.
    expect(frames.rules).toMatch(/retry\s+2\s+0 filed · 0 dismissed · 0 resolved · 2 unknown/)
    expect(frames.rules).not.toMatch(/retry\s+0/)
    await press('5', 'g', 'c')
    expect(copied.at(-1)).toBe('Rule retry: 2 unknown, from before statuses · 0 findings with statuses: 0 filed, 0 dismissed, 0 resolved · no dismissal rate\n')
    expect(frames.stages).toMatch(/execute\s+1\s+100%/)
    await press('6', 'G', 'k', 'k', 'k', 'k', 'k', 'c')
    expect(copied.at(-1)).toBe('Stage execute, left failed 1 of 1: no reason recorded (2-1)\n')
    expect(frames.lite).toContain('No routing recorded yet')
    expect(frames.lite).toContain('2 older reviews from before routing was recorded, left out')
    close()
  })

  it('says the unknown findings of a rule at 60×20, where the columns after the count are gone', async () => {
    seedOld()
    const { press, close } = open({ columns: 60, rows: 20 })
    const rules = await press('u', '5')
    fits(rules, { columns: 60, rows: 20 })
    expect(rules).toMatchSnapshot('older reviews 60x20 rules')
    expect(rules).toMatch(/retry\s+2\n/)
    // The line under the rows leads with them.
    expect(rules).toContain('retry: 2 unknown, from before statuses')
    close()
  })

  it('shares out Lite runs a deeper review followed, not the deeper reviews, and no level of no review', async () => {
    seedEscalations()
    const { doc } = exported()
    expect(doc.lite!.escalations.total).toBe(3)
    const copied: string[] = []
    const { press, close } = open({ columns: 100, rows: 30 }, { copied })
    const lite = await press('u', '7')
    fits(lite, { columns: 100, rows: 30 })
    expect(lite).toMatchSnapshot('one Lite run followed three times')
    // One Lite run, followed: 1 of 1, 100%, never 300%, with the three deeper reviews said.
    expect(lite).toMatch(/followed deeper\s+1\s+100% █+\s+3 deeper reviews/)
    expect(lite).not.toMatch(/([2-9]\d\d|\d{4,})%/)
    // No review was overridden: its levels show no share.
    expect(lite).toMatch(/Overridden\s+0\s+0%\s*\n\s+│\s+lite\s+0\s*\n/)
    await press('C')
    expect(copied.at(-1)).toContain('\n  followed deeper: 1 (100%) · 3 deeper reviews · 0 as suggested · 3 same head\n')
    expect(copied.at(-1)).toContain('\nOverridden: 0 (0%)\n  lite: 0\n')
    // A recorded time under a second is "<1s", not "0s".
    expect(await press('4')).toMatch(/plan\s+[\d.]+\s+0 of 0 accepted · 11k input · time <1s/)
    close()
  })

  it('reads the stats export only when one of its tabs first shows, and once', async () => {
    seed({ more: true })
    const source = openSource(root)
    let reads = 0
    const counted: ReviewSource = { ...source, analytics: () => { reads++; return source.analytics!() } }
    const { press, close } = open({ columns: 100, rows: 30 }, { source: counted })
    await press('u', '2', '3')
    expect(reads).toBe(0)
    expect(await press('4')).toMatch(/Standard\s+0\.\d{3}/)
    await press('5', '6', '7', '1', '4')
    expect(reads).toBe(1)
    close()
  })
})

describe('usage', () => {
  it('copies the selected row on c and the whole tab on C', async () => {
    seed()
    const copied: string[] = []
    const { press, close } = open({ columns: 100, rows: 30 }, { copied })
    await press('u')
    // Down to the first stage under every level: setup.
    expect(await press('j', 'c')).toContain('copied setup (tokens)')
    expect(copied[0]).toMatch(/^Tokens, every level, setup: 330,000 input tokens \(330k, \d+%\), 3 calls/)
    expect(await press('C')).toContain('copied the tokens tab')
    expect(copied[1]).toMatch(/^Usage · Tokens · github\.com\/example\/tasks\n/)
    expect(copied[1]).toContain('1 run without a usage record')
    expect(copied[1]).toMatch(/\n {2}audit: 2\.42M \(80%\) · 17 calls\n/)
    await press('3', 'C')
    expect(copied[2]).toMatch(/Resolved: 2 \(50%\)/)
    expect(copied[2]).toContain('Resolved overlaps filed and dismissed')
    close()
  })

  it('opens from the review and the palette; esc goes back without a sidebar', async () => {
    seed()
    const { press, close } = open({ columns: 60, rows: 20 }, { initial: true })
    await settle()
    expect(await press('u')).toContain('reviewkit  usage')
    // Below 80 columns esc goes back down the screens: to the review.
    expect(await press(KEY.escape)).not.toContain('reviewkit  usage')
    // The palette lists it where there is no sidebar.
    // The palette is longer than the screen (a review has run commands too): filter to find it.
    expect(await press(KEY.ctrlP, 'u', 's', 'a', 'g', 'e')).toContain('Go to usage')
    expect(await press(KEY.enter)).toContain('reviewkit  usage')
    close()
  })

  it('opens from Home', async () => {
    seed()
    const { frame, press, close } = open({ columns: 100, rows: 30 }, { home: true })
    await settle()
    expect(frame()).toContain('What do you want to do now?')
    expect(await press('u')).toContain('Every level')
    close()
  })

  it('lists it in the sidebar after History', async () => {
    seed()
    const { press, close } = open({ columns: 130, rows: 30 })
    const frame = await press('u')
    expect(frame).toMatch(/History[\s\S]*∑\s+Usage/)
    expect(frame).toMatch(/Usage\s+github\.com\/example\/tasks/)
    close()
  })

  it('fits 40×10', async () => {
    seed()
    const { press, close } = open({ columns: 40, rows: 10 })
    const frame = await press('u')
    fits(frame, { columns: 40, rows: 10 })
    expect(frame).toContain('Every level')
    close()
  })

  it('types u into the history filter instead of opening usage', async () => {
    seed()
    const { press, close } = open({ columns: 100, rows: 30 })
    const frame = await press('/', 'u')
    expect(frame).toContain('/u')
    expect(frame).not.toContain('reviewkit  usage')
    close()
  })

  it('keeps u as undo in settings', async () => {
    seed()
    const { press, close } = open({ columns: 100, rows: 30 })
    await press('s', ' ')
    const undone = await press('u')
    expect(undone).not.toContain('unsaved')
    expect(undone).toMatch(/Stages\s+Budget/)
    close()
  })

  it('says usage can’t be read where the source has none', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const { press, close } = open({ columns: 100, rows: 30 }, { source })
    expect(await press('u')).toContain('Usage can’t be read here')
    close()
  })
})
