// Run progress rendered with ink-testing-library over seeded state databases: each stage
// state, the budget, the revert check and a checkpoint, at 100×30 and 60×20. The clock and
// the poll are fake timers (Date and setInterval); Ink's own frame timer stays real.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { STANDARD_NEARBY } from '../../../scripts/review/profiles'
import { TESTING_SKIP_REASON } from '../../../scripts/review/testing'
import { openDb } from '../../../scripts/review/db'
import type { Run } from '../../../scripts/review/run-records'
import type { Review } from '../../../scripts/review/check-review'
import { abandonRun, BUDGET_WAIT } from '../../../scripts/review/run-lifecycle'
import { attemptsMs, duration, timingSuffix } from '../../../scripts/tui/progress'
import { recordSpans } from '../../../scripts/review/timings'
import { initialRun, openSource, type ReviewSource } from '../../../scripts/tui/source'
import { codeReview, flat, INJECTED, paneText, PAYLOADS, qaReview, withoutSummary } from './fixtures'
import { makeRepo, seedActive, seedRun, step } from './seed'
import { acknowledgePrCode, prCodeAcknowledged } from '../../../scripts/review/pr-code-consent'

const T0 = Date.parse('2026-11-26T10:00:00.000Z')
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

let dir: string
let root: string
let dbFile: string
const saved = { db: process.env.REVIEWKIT_STATE_DB, config: process.env.REVIEWKIT_CONFIG_DIR }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-progress-'))
  root = makeRepo(join(dir, 'repo'))
  dbFile = join(dir, 'state.db')
  process.env.REVIEWKIT_STATE_DB = dbFile
  process.env.REVIEWKIT_CONFIG_DIR = join(dir, 'config')
  // Fake the clock and the poll; Ink's frame timer (setTimeout) and settle stay real.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(T0)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const [name, value] of [['REVIEWKIT_STATE_DB', saved.db], ['REVIEWKIT_CONFIG_DIR', saved.config]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  rmSync(dir, { recursive: true, force: true })
})

/** Move the clock on, as the run's stages take time. */
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000)

type Measure = ReviewSource['measure']

/** The real source over the seeded database, with the host-log measurement replaced: the test controls the tokens. */
function sourceWith(used: number | null = 850_000, measure?: Measure) {
  const real = openSource(root)
  const source: ReviewSource = {
    ...real,
    measure: vi.fn<Measure>(measure ?? (async () => ({ used, gaps: used === null ? ['No attributable host token records were found.'] : [] }))),
  }
  const progress = vi.spyOn(source, 'progress')
  return { source, progress, measure: source.measure as ReturnType<typeof vi.fn<Measure>> }
}



/** A live revert check: a lock in the workspace held by a live process (this one), as revert-job.ts takes it. */
function revertRunning(run: Run) {
  const lock = join(run.root, run.workspace, 'revert-check.lock')
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, '1'), JSON.stringify({ pid: process.pid, base: 'b', head: run.head }))
}

function revertDone(run: Run) {
  mkdirSync(join(run.root, run.workspace), { recursive: true })
  writeFileSync(join(run.root, run.workspace, 'revert-check.json'), JSON.stringify({
    base: 'b', head: run.head, applicable: true,
    summary: { 'detects-change': 3, crashed: 0, 'still-passes (new case)': 1, 'still-passes (edited case)': 0, 'broken-at-head': 0, 'not-run': 0 },
  }))
}

/** Run a seeded run's stages to its report, then finish it with `review` as its record, as a delivered run is finished. */
async function finishSeeded(run: Run, review: Review, stages: readonly ('plan' | 'explain' | 'audit' | 'report')[] = ['plan', 'explain', 'audit', 'report']) {
  for (const stage of stages) {
    step(dbFile, run, 'begin', stage)
    step(dbFile, run, 'done', stage)
  }
  step(dbFile, run, 'begin', 'finish')
  const db = openDb(dbFile)
  try {
    const { saveReviewRecord } = await import('../../../scripts/review/run-records')
    const { stageStep } = await import('../../../scripts/review/run-lifecycle')
    saveReviewRecord(db, run.key, { review: { ...review, reviewId: run.id } })
    stageStep(db, run.key, 'done', 'finish')
  } finally {
    db.close()
  }
}

const CODE_SKIP = { nearby: STANDARD_NEARBY, handoff: 'off', execute: 'off' }

describe('run progress entry points', () => {

  it('offers only commands a person types: the budget checkpoint is answered in the agent session', () => {
    const user = new Set(COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name))
    const budget = COMMAND_REGISTRY.filter((entry) => entry.name === 'budget')
    expect(budget.map((entry) => entry.audience)).toEqual(['agent'])
  })
})

describe('where the time went (#152)', () => {

  it('counts the attempt still running, up to now, in the attempts\' time', () => {
    const now = Date.parse('2026-11-26T10:01:00.000Z')
    expect(attemptsMs({ count: 2, ms: 30_000, runningSince: '2026-11-26T10:00:40.000Z' }, now)).toBe(50_000)
    expect(attemptsMs({ count: 2, ms: 30_000 }, now)).toBe(30_000)
    expect(attemptsMs({ count: 2, ms: null }, now)).toBeNull()
  })

  it('adds nothing for a run without timings', () => {
    expect(timingSuffix({})).toBe('')
    expect(timingSuffix({ setupMs: 65_000 })).toBe(' · setup 1m 05s')
  })
})

describe('durations', () => {
  it('reads as seconds, minutes and hours', () => {
    expect([0, 999, 12_000, 65_000, 3_600_000 + 120_000].map(duration)).toEqual(['0s', '0s', '12s', '1m 05s', '1h 02m'])
  })
})
