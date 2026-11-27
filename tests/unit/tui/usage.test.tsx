// The Usage screen (#154) over a seeded state database, rendered with ink-testing-library at
// 100×30, 60×20 and 40×10: tokens per level and stage, runs by outcome, what became of the
// findings; `u` from the other screens and the palette, `c`/`C`, and `u` still undoing in settings.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { addFinding, type FindingInput } from '../../../scripts/review/findings'
import { recordDecision, recordLifecycle } from '../../../scripts/review/lifecycle'
import { repoKey } from '../../../scripts/review/repo'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import type { Run, RunConfig } from '../../../scripts/review/run-records'
import { cancelRun, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { saveUsageCollection } from '../../../scripts/review/history'
import type { UsageRow } from '../../../scripts/review/attribution'
import type { UsageCollection } from '../../../scripts/review/usage'
import { App, type Size } from '../../../scripts/tui/app'
import { openSetup } from '../../../scripts/tui/setup'
import { openSource, type ReviewSource } from '../../../scripts/tui/source'
import { USAGE_MORE } from '../../../scripts/tui/screens/Usage'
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
 */
function seed() {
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
      for (const stage of ['execute', 'nearby'] as const) stageStep(db, run.key, 'skip', stage, 'off')
      stageStep(db, run.key, 'begin', 'report')
      stageStep(db, run.key, 'done', 'report')
      stageStep(db, run.key, 'skip', 'handoff', 'off')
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
    expect(await press(KEY.ctrlP)).toContain('Go to usage')
    expect(await press('u', 's', 'a', 'g', 'e', KEY.enter)).toContain('reviewkit  usage')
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
