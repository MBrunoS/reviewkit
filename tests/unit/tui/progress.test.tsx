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
import { App, type Size } from '../../../scripts/tui/app'
import { attemptsMs, duration, timingSuffix } from '../../../scripts/tui/progress'
import { recordSpans } from '../../../scripts/review/timings'
import { PROGRESS_ACTIONS } from '../../../scripts/tui/screens/RunProgress'
import { initialRun, openSource, type ReviewSource } from '../../../scripts/tui/source'
import { codeReview, flat, INJECTED, paneText, PAYLOADS, qaReview, withoutSummary } from './fixtures'
import { makeRepo, seedActive, seedRun, step } from './seed'
import { acknowledgePrCode, prCodeAcknowledged } from '../../../scripts/review/pr-code-consent'

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]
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

function watch(run: Run, size: Size, used?: number | null, measure?: Measure) {
  const { source, progress, measure: measuring } = sourceWith(used, measure)
  const notify = vi.fn<(text: string) => void>()
  const app = render(<App source={source} initial={{ pr: 7, run: run.id }} size={size} notify={notify} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  /** Let the poll fire `seconds` times, a second apart, and Ink draw. */
  const tick = async (seconds = 1) => {
    for (let i = 0; i < seconds; i++) {
      vi.advanceTimersByTime(1000)
      await settle()
    }
    return frame()
  }
  /** The first frame, and the first measurement started and, when it resolves soon, drawn: under load a fixed wait isn't enough. */
  const start = async () => {
    for (let i = 0; i < 100 && !measuring.mock.calls.length; i++) await settle()
    await Promise.allSettled(measuring.mock.results.map((result) => Promise.race([result.value, settle()])))
    await settle()
  }
  return { app, frame, tick, start, source, progress, notify, measure: measuring, close: () => { app.unmount(); source.close() } }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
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

describe.each(SIZES)('run progress at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('draws each stage state: pending, running, done, skipped with its reason, and failed', async () => {
    const run = seedActive(dbFile, root, { tokens: 2_000_000, skip: { nearby: STANDARD_NEARBY } })
    later(5)
    step(dbFile, run, 'begin', 'plan')
    step(dbFile, run, 'begin', 'explain')
    later(60)
    const frames: Record<string, string> = {}
    const view = watch(run, size)
    await view.start()
    frames.starting = await view.tick()

    later(40)
    step(dbFile, run, 'done', 'plan')
    step(dbFile, run, 'done', 'explain')
    later(10)
    step(dbFile, run, 'begin', 'audit')
    revertRunning(run)
    frames.auditing = await view.tick(3)

    later(30)
    step(dbFile, run, 'fail', 'audit', 'audit.md was not written: the worker stopped')
    rmSync(join(run.root, run.workspace, 'revert-check.lock'), { recursive: true })
    revertDone(run)
    frames.failed = await view.tick()

    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    expect(frames.starting).toMatch(/▶ Plan\s+(?:running\s+)?1m 01s/)
    expect(frames.starting).toMatch(/· Audit\s+(?:pending\s+)?after plan/)
    expect(frames.starting).toMatch(/- Nearby\s+(?:skipped\s+)?Standard: runs at/)
    expect(frames.starting).toContain('Revert  waiting · starts before the audit')
    expect(frames.auditing).toMatch(/✓ Plan\s+(?:done\s+)?1m 41s/)
    expect(frames.auditing).toMatch(/▶ Audit\s+(?:running\s+)?3s/)
    expect(frames.auditing).toContain('Revert  running')
    expect(frames.failed).toMatch(/✗ Audit\s+(?:failed\s+)?33s\s+audit.md was not written/)
    expect(paneText(frames.failed)).toContain(flat('Revert  done · 3 detects-change · 1 still-passes (new case)'))
    // A failed stage may begin again.
    expect(frames.failed).toContain('Next: audit')
    view.close()
  })

  it('shows a budget checkpoint read-only, with the commands that answer it', async () => {
    const run = seedActive(dbFile, root, { level: 'deep', tokens: 500_000 })
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      step(dbFile, run, 'begin', stage)
      later(20)
      step(dbFile, run, 'done', stage)
    }
    const view = watch(run, size, 640_000)
    await view.start()
    const frame = await view.tick()
    fits(frame, size)
    expect(frame).toMatchSnapshot(`${name} checkpoint`)
    expect(frame).toContain('Budget checkpoint: spent with optional work left')
    expect(frame).toContain('~640k of 500k input tokens · budget spent')
    expect(frame).toContain('reviewkit budget 7-1')
    view.close()
  })

  it('opens a report that has a summary on the Summary tab, the first, when the run you watch finishes', async () => {
    const run = seedActive(dbFile, root, { skip: { nearby: STANDARD_NEARBY, handoff: 'off', execute: 'off' } })
    for (const stage of ['plan', 'explain', 'audit', 'report'] as const) {
      step(dbFile, run, 'begin', stage)
      step(dbFile, run, 'done', stage)
    }
    step(dbFile, run, 'begin', 'finish')
    const view = watch(run, size)
    await view.start()
    const db = openDb(dbFile)
    try {
      const { saveReviewRecord } = await import('../../../scripts/review/run-records')
      const { stageStep } = await import('../../../scripts/review/run-lifecycle')
      saveReviewRecord(db, run.key, { review: { ...codeReview(), reviewId: run.id } })
      later(5)
      stageStep(db, run.key, 'done', 'finish')
    } finally {
      db.close()
    }
    await view.tick()
    await settle()
    const finished = view.frame()
    fits(finished, size)
    expect(finished).toMatch(/Summary {3}Findings 5 {3}Reading guide 8 {3}Runs 1 {3}Stages/)
    expect(finished).toContain('What this PR does')
    expect(finished).toContain('Save tasks with retry handling.')
    expect(view.notify.mock.calls).toEqual([['ReviewKit: review of PR #7 finished']])
    view.close()
  })

  it('opens the report on Findings once the run you watch finishes, and tells the terminal once', async () => {
    const run = seedActive(dbFile, root, { skip: { nearby: STANDARD_NEARBY, handoff: 'off', execute: 'off' } })
    for (const stage of ['plan', 'explain', 'audit', 'report'] as const) {
      step(dbFile, run, 'begin', stage)
      later(30)
      step(dbFile, run, 'done', stage)
    }
    step(dbFile, run, 'begin', 'finish')
    const view = watch(run, size)
    await view.start()
    expect(view.frame()).toMatch(/▶ Finish\s+(?:running\s+)?/)
    const db = openDb(dbFile)
    try {
      const { saveReviewRecord } = await import('../../../scripts/review/run-records')
      const { stageStep } = await import('../../../scripts/review/run-lifecycle')
      saveReviewRecord(db, run.key, { review: { ...withoutSummary(codeReview()), reviewId: run.id } })
      later(5)
      stageStep(db, run.key, 'done', 'finish')
    } finally {
      db.close()
    }
    expect(view.notify).not.toHaveBeenCalled()
    await view.tick()
    // Finding it finished, the review screen loads its report and opens it on Findings: one more render.
    await settle()
    const finished = view.frame()
    fits(finished, size)
    expect(finished).toMatchSnapshot(`${name} finished`)
    expect(finished).toContain('Request changes')
    expect(finished).toMatch(/Findings 5 {3}Reading guide 8 {3}Runs 1 {3}Stages/)
    expect(view.notify.mock.calls).toEqual([['ReviewKit: review of PR #7 finished']])
    // Its stages, the last tab, say it finished; going back to them tells the terminal nothing more.
    await settle()
    view.app.stdin.write('4')
    await settle()
    expect(view.frame()).toContain('Finished in 2m 05s')
    expect(view.frame()).toMatch(/✓ Finish\s+(?:done\s+)?5s/)
    await view.tick(2)
    expect(view.frame()).toContain('Finished in 2m 05s')
    expect(view.notify).toHaveBeenCalledTimes(1)
    view.close()
  })

  it('opens the stages of a run that had already finished, staying on them and telling the terminal nothing', async () => {
    const run = seedRun(dbFile, root, withoutSummary(codeReview()), { head: 'h1' })
    const view = watch(run, size)
    await view.start()
    // Stages, the last tab.
    view.app.stdin.write('4')
    await view.tick(2)
    expect(view.frame()).toContain('Finished in')
    expect(view.notify).not.toHaveBeenCalled()
    view.close()
  })

  it('tells the terminal, but stays where you are, when you left the stages before the run finished', async () => {
    const run = seedActive(dbFile, root, { skip: { nearby: STANDARD_NEARBY, handoff: 'off', execute: 'off' } })
    for (const stage of ['plan', 'explain', 'audit', 'report'] as const) {
      step(dbFile, run, 'begin', stage)
      later(30)
      step(dbFile, run, 'done', stage)
    }
    step(dbFile, run, 'begin', 'finish')
    const view = watch(run, size)
    await view.start()
    // Runs, the tab before Stages.
    view.app.stdin.write('h')
    await settle()
    expect(view.frame()).toMatch(/run 1 /)
    const db = openDb(dbFile)
    try {
      const { saveReviewRecord } = await import('../../../scripts/review/run-records')
      const { stageStep } = await import('../../../scripts/review/run-lifecycle')
      saveReviewRecord(db, run.key, { review: { ...withoutSummary(codeReview()), reviewId: run.id } })
      stageStep(db, run.key, 'done', 'finish')
    } finally {
      db.close()
    }
    await view.tick(2)
    expect(view.frame()).toMatch(/run 1 +standard +finished/)
    expect(view.frame()).toContain('● Runs 1')
    expect(view.notify.mock.calls).toEqual([['ReviewKit: review of PR #7 finished']])
    view.close()
  })
})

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

describe('telling you a review finished', () => {
  const size = SIZES[0]
  /** Run a palette command by what its label says. */
  const command = async (view: ReturnType<typeof watch>, words: string) => {
    for (const key of [':', ...words, '\r']) { view.app.stdin.write(key); await settle() }
    return view.frame()
  }

  it('says nothing for a run that finished while you were away, even when the review you come back to still thinks it goes', async () => {
    const first = seedRun(dbFile, root, withoutSummary(codeReview()), { head: 'h1' })
    const second = seedActive(dbFile, root, { head: 'h2', skip: CODE_SKIP })
    // Run 1 named: the review opens on Runs, with run 2 going in the target it read.
    const view = watch(first, size)
    await view.start()
    expect(view.frame()).toMatch(/run 2 +standard +▶ running/)
    expect(await command(view, 'go to history')).not.toContain('● Runs')
    await finishSeeded(second, withoutSummary(codeReview()))
    // History reads the lists again, not the review under it.
    await view.tick(2)
    await command(view, 'go to review')
    // Run 2's stages, from a review that still has it going: what is read is that it finished.
    for (const key of ['k', '\r']) { view.app.stdin.write(key); await settle() }
    await view.tick(2)
    expect(view.frame()).toContain('Finished in')
    expect(view.notify).not.toHaveBeenCalled()
    view.close()
  })

  it('opens the report and tells you once when the review reads the finish before its stages do', async () => {
    const run = seedActive(dbFile, root, { skip: CODE_SKIP })
    const view = watch(run, size)
    await view.start()
    await view.tick()
    // The stages keep reading it going for a while; the review's own refresh sees it finish first.
    const going = view.source.progress(run.id)
    view.progress.mockImplementation(() => going)
    await finishSeeded(run, withoutSummary(codeReview()))
    await view.tick(2)
    expect(view.notify.mock.calls).toEqual([['ReviewKit: review of PR #7 finished']])
    expect(view.frame()).toMatch(/Findings 5 {3}Reading guide 8 {3}Runs 1 {3}Stages/)
    expect(view.frame()).not.toContain('● Blockers')
    view.progress.mockRestore()
    await view.tick(2)
    expect(view.frame()).toContain('● Blockers 1')
    expect(view.notify).toHaveBeenCalledTimes(1)
    view.close()
  })

  it('tells you once for each of two reviews you watched', async () => {
    const seven = seedActive(dbFile, root, { head: 'h7', skip: CODE_SKIP })
    const eight = seedActive(dbFile, root, { head: 'h8', pr: 8, skip: CODE_SKIP })
    const view = watch(seven, size)
    await view.start()
    await view.tick()
    // PR 8's stages: the other review still going.
    expect(await command(view, 'next review still going')).toContain('PR #8')
    await view.tick()
    await finishSeeded(seven, withoutSummary(codeReview()))
    await finishSeeded(eight, { ...withoutSummary(codeReview()), subject: { ...withoutSummary(codeReview()).subject, pullRequest: 8 } })
    await view.tick(3)
    expect(view.notify.mock.calls.map(([text]) => text).sort()).toEqual(['ReviewKit: review of PR #7 finished', 'ReviewKit: review of PR #8 finished'])
    await view.tick(2)
    expect(view.notify).toHaveBeenCalledTimes(2)
    view.close()
  })

  it('opens a QA run\'s report on its hand-off', async () => {
    const skip = { ...Object.fromEntries(['explain', 'audit', 'nearby'].map((s) => [s, TESTING_SKIP_REASON])), execute: 'off', handoff: 'off' }
    const run = seedActive(dbFile, root, { testing: true, skip })
    const view = watch(run, size)
    await view.start()
    await view.tick()
    await finishSeeded(run, withoutSummary(qaReview()), ['plan', 'report'])
    await view.tick(2)
    expect(view.frame()).toMatch(/Hand-off \d+ {3}Reading guide \d+ {3}Runs 1 {3}Stages/)
    expect(view.frame()).toContain('● Cases')
    expect(view.notify.mock.calls).toEqual([['ReviewKit: review of PR #7 finished']])
    view.close()
  })
})

describe('run progress follows the run profile', () => {
  it("names a Lite run's single pass, and its revert check is off", async () => {
    const run = seedActive(dbFile, root, { level: 'lite', skip: Object.fromEntries(['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff'].map((s) => [s, 'Lite'])) })
    step(dbFile, run, 'begin', 'report')
    const view = watch(run, SIZES[0])
    await view.start()
    const frame = await view.tick()
    expect(frame).toMatchSnapshot('lite')
    expect(frame).toMatch(/▶ Report\s+running\s+1s\s+the whole review, in one pass/)
    expect(frame).toContain('Revert  off · Lite runs no revert check')
    view.close()
  })

  it('shows a QA run skipping the code review stages, and execute on demand only at Standard code review', async () => {
    const run = seedActive(dbFile, root, { testing: true, skip: Object.fromEntries(['explain', 'audit', 'nearby'].map((s) => [s, TESTING_SKIP_REASON])) })
    step(dbFile, run, 'begin', 'plan')
    const view = watch(run, SIZES[0])
    await view.start()
    const frame = await view.tick()
    expect(frame).toMatchSnapshot('qa')
    expect(frame).toContain('PR #7 · standard QA')
    expect(frame).toMatch(/- Audit\s+skipped\s+QA run: no code review/)
    expect(frame).not.toContain('only for an untested')
    view.close()

    const review = seedActive(dbFile, root, { head: 'h10' })
    // Wide enough for the whole of the execute stage's reason on its row.
    const standard = watch(review, { columns: 140, rows: 30 })
    await standard.start()
    expect(await standard.tick()).toMatch(/· Execute\s+pending\s+after plan, audit · only for an untested high-risk case/)
    standard.close()
  })
})

describe('copying the stages', () => {
  it('copies the selected stage with c and every stage with C, and the status bar shows the arrows', async () => {
    const run = seedActive(dbFile, root, { tokens: 2_000_000 })
    step(dbFile, run, 'begin', 'plan')
    later(20)
    step(dbFile, run, 'done', 'plan')
    step(dbFile, run, 'begin', 'explain')
    const { source } = sourceWith(100_000)
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={source} initial={{ pr: 7, run: run.id }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    await settle()
    await settle()
    expect(frame()).toContain('↑/↓ move')
    expect(frame()).not.toContain('j/k')
    app.stdin.write('c')
    await settle()
    expect(frame()).toContain('copied the plan stage')
    expect(copied[0].text).toMatch(/^Plan · run 7-1\n  State: ✓ done\n  Started: \d\d:\d\d:\d\d {2}· {2}ended \d\d:\d\d:\d\d\n  Took: 20s\n/)
    expect(copied[0].name).toBe('reviewkit-7-1-plan.txt')
    // j still moves; c copies the stage selected.
    app.stdin.write('j')
    await settle()
    app.stdin.write('c')
    await settle()
    expect(copied[1].text).toMatch(/^Explain · run 7-1\n  State: ▶ running/)
    app.stdin.write('C')
    await settle()
    expect(frame()).toMatch(/copied \d+ stages/)
    const all = copied[2].text
    expect(all).toMatch(/^Run 7-1 · PR #7 · /)
    expect(all).toContain('\nTokens: ')
    expect(all).toMatch(/\n- Plan: done · 20s/)
    expect(all).toMatch(/\n- Explain: running/)
    app.unmount()
    source.close()
  })
})

describe('polling', () => {
  it('updates the elapsed time every second and picks up stage changes from the database', async () => {
    const run = seedActive(dbFile, root)
    step(dbFile, run, 'begin', 'plan')
    const view = watch(run, SIZES[0])
    await view.start()
    expect(view.frame()).toMatch(/Running plan · 0s/)
    expect(await view.tick()).toMatch(/Running plan · 1s/)
    expect(await view.tick(2)).toMatch(/Running plan · 3s/)
    step(dbFile, run, 'done', 'plan')
    const after = await view.tick()
    expect(after).toMatch(/✓ Plan\s+done\s+3s/)
    expect(after).toMatch(/Next: explain, audit · 4s/)
    view.close()
  })

  it('measures tokens soon after opening, then every 15 seconds, not every poll', async () => {
    const run = seedActive(dbFile, root, { tokens: 2_000_000 })
    const view = watch(run, SIZES[0])
    await view.start()
    expect(view.measure).toHaveBeenCalledTimes(1)
    expect(paneText(await view.tick())).toContain('~850k of 2.00M input tokens · within the soft budget · measured 1s ago')
    await view.tick(13)
    expect(view.measure).toHaveBeenCalledTimes(1)
    await view.tick(1)
    expect(view.measure).toHaveBeenCalledTimes(2)
    expect(view.progress.mock.calls.length).toBeGreaterThanOrEqual(15)
    view.close()
  })

  it('backs off to a minute after a slow measurement', async () => {
    const run = seedActive(dbFile, root)
    // Each measurement takes 2 s of the (fake) clock: large logs.
    const view = watch(run, SIZES[0], undefined, async () => {
      vi.setSystemTime(Date.now() + 2000)
      return { used: 1000, gaps: [] }
    })
    await view.start()
    expect(view.measure).toHaveBeenCalledTimes(1)
    await view.tick(30)
    expect(view.measure).toHaveBeenCalledTimes(1)
    await view.tick(30)
    expect(view.measure).toHaveBeenCalledTimes(2)
    view.close()
  })

  it('answers keys while a measurement is still running, and stops it when the screen closes', async () => {
    const run = seedActive(dbFile, root)
    let signal: AbortSignal | undefined
    // A measurement that takes far longer than the test: reading 400 MB of logs.
    const view = watch(run, SIZES[0], undefined, (_id, given) => {
      signal = given
      return new Promise(() => {})
    })
    await view.start()
    expect(view.measure).toHaveBeenCalledTimes(1)
    expect(view.frame()).toContain('Tokens  not measured yet')
    view.app.stdin.write('r')
    await settle()
    expect(view.frame()).toContain('reviewkit  history')
    expect(signal?.aborted).toBe(true)
    view.close()
  })

  it('stops polling the database and the logs when the screen closes', async () => {
    const run = seedActive(dbFile, root)
    const view = watch(run, SIZES[0])
    await view.start()
    await view.tick(2)
    view.app.unmount()
    const polls = view.progress.mock.calls.length
    const measured = view.measure.mock.calls.length
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(view.progress.mock.calls.length).toBe(polls)
    expect(view.measure.mock.calls.length).toBe(measured)
    expect(vi.getTimerCount()).toBe(0)
    view.source.close()
  })

  it('stops polling once the run has stopped, and says how it stopped', async () => {
    const run = seedActive(dbFile, root)
    step(dbFile, run, 'begin', 'plan')
    const view = watch(run, SIZES[0])
    await view.start()
    later(30)
    const db = openDb(dbFile)
    try {
      abandonRun(db, run.key, 'cancelled')
    } finally {
      db.close()
    }
    const stopped = await view.tick()
    expect(stopped).toContain('Stopped after 30s: cancelled')
    expect(stopped).toMatch(/✗ Plan\s+failed\s+30s\s+Run cancelled/)
    const polls = view.progress.mock.calls.length
    await view.tick(5)
    expect(view.progress.mock.calls.length).toBe(polls)
    // Only the review's watch for changes from other processes is left (#158): one interval.
    expect(vi.getTimerCount()).toBe(1)
    view.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the last good read on screen when a read fails, and shows why', async () => {
    const run = seedActive(dbFile, root)
    const view = watch(run, SIZES[0])
    await view.start()
    view.progress.mockImplementationOnce(() => { throw new Error(`database is locked ${PAYLOADS.clear}`) })
    const frame = await view.tick()
    expect(frame).toContain('database is locked')
    expect(frame).toContain('plan')
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    view.close()
  })
})

describe('the budget, as checkpoint() checks it', () => {
  /** run_budgets as checkpoint() leaves it at a stage boundary. */
  function recordBudget(run: Run, used: number) {
    const db = openDb(dbFile)
    try {
      db.prepare('INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, ?, NULL, ?, ?)').run(run.key, 1000, used, new Date().toISOString())
    } finally {
      db.close()
    }
  }

  it("doesn't call a recorded count spent, or measured, when the logs show nothing: budget says unmeasured", async () => {
    const run = seedActive(dbFile, root, { tokens: 1000 })
    recordBudget(run, 5000)
    step(dbFile, run, 'begin', 'plan')
    const view = watch(run, SIZES[0], null)
    await view.start()
    const frame = await view.tick()
    expect(frame).toContain('Running plan')
    expect(paneText(frame)).toContain(flat('Tokens  ? of 1k input tokens · No attributable host token records were found · last recorded ~5k'))
    expect(frame).not.toContain('checkpoint')
    expect(frame).not.toContain('measured')
    view.close()
  })

  it('shows the checkpoint while a stage runs too, as next and work find it', async () => {
    const run = seedActive(dbFile, root, { level: 'deep', tokens: 1000 })
    step(dbFile, run, 'begin', 'plan')
    const view = watch(run, SIZES[0], 5000)
    await view.start()
    const running = await view.tick()
    // The headline keeps the running stage; the box says when the agent asks.
    expect(running).toContain('▶ Running plan')
    expect(paneText(running)).toContain('~5k of 1k input tokens · budget spent; optional work waits for your answer')
    expect(running).toContain('Budget checkpoint: spent with optional work left (execute, nearby)')
    step(dbFile, run, 'done', 'plan')
    const between = await view.tick()
    expect(between).toContain('! Budget checkpoint: optional work waits for your answer')
    view.close()
  })
})

describe('a run nothing runs', () => {
  it('says at once that nothing runs it and that R runs it (#161), and stops saying so once a stage begins', async () => {
    const run = seedActive(dbFile, root)
    const view = watch(run, SIZES[0])
    await view.start()
    const idle = await view.tick()
    expect(idle).toContain('Not started: nothing runs this review')
    const text = flat(paneText(idle))
    expect(text).toContain('Nothing runs this review yet, so no stage will start')
    expect(text).toContain(`R runs it with your own Claude Code or Codex (reviewkit run drive ${run.id})`)
    expect(idle).toContain('R run it')
    expect(text).not.toContain('resume run')
    // Never the two-hour "may have stopped": no session ever ran it.
    later(3 * 60 * 60)
    expect(await view.tick()).not.toContain('Nothing has happened')
    step(dbFile, run, 'begin', 'plan')
    const running = await view.tick()
    expect(running).toContain('▶ Running plan')
    expect(running).not.toContain('Nothing runs this review')
    view.close()
  })

  it('says first that a run waiting for its estimate waits for you, and that R confirms it', async () => {
    const run = seedActive(dbFile, root)
    const db = openDb(dbFile)
    try { db.prepare("UPDATE runs SET waiting_for = 'confirmation', waiting_reason = 'Ultra: confirm the estimate' WHERE key = ?").run(run.key) } finally { db.close() }
    const view = watch(run, SIZES[0])
    await view.start()
    const waiting = await view.tick()
    expect(waiting).toContain('Waiting for you: Ultra: confirm the estimate; R confirms and runs it, x cancels it')
    expect(waiting).not.toContain('Not started: nothing runs this review')
    view.close()
  })

  it("R's question says when ReviewKit already runs as many reviews on the run's host as a plan allows (#161)", async () => {
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'config', 'settings.json'), '{"planReviews":1}')
    const launched = seedActive(dbFile, root, { head: 'h-launched' })
    const db = openDb(dbFile)
    try { db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 60 * 60_000, launched.key) } finally { db.close() }
    const run = seedActive(dbFile, root)
    const view = watch(run, SIZES[0])
    await view.start()
    await view.tick()
    view.app.stdin.write('R')
    await settle()
    expect(flat(view.frame())).toContain('1 review already runs on Claude Code, your limit on a plan is 1. Run')
    view.app.stdin.write('n')
    await settle()
    view.close()
  })

  it('says a run stopped at its budget checkpoint waits for you, and R answers it with c or f, then runs it on (#161, e)', async () => {
    const run = seedActive(dbFile, root, { tokens: 200_000 })
    step(dbFile, run, 'begin', 'explain')
    step(dbFile, run, 'done', 'explain')
    const db = openDb(dbFile)
    try {
      db.prepare("UPDATE runs SET config_json = json_set(config_json, '$.driver', 'claude'), waiting_for = 'budget', waiting_reason = ?, waiting_since = ? WHERE key = ?").run(BUDGET_WAIT, new Date().toISOString(), run.key)
      db.prepare('INSERT INTO run_budgets (run, tokens, decision, used, updated_at) VALUES (?, 200000, NULL, 210000, ?)').run(run.key, new Date().toISOString())
      // Running PR code is allowed here: R asks only the budget's question (#185).
    } finally { db.close() }
    acknowledgePrCode(root)
    const view = watch(run, SIZES[0], 210_000)
    const drive = vi.fn(async () => 'running' as const)
    view.source.drive = drive
    await view.start()
    const waiting = await view.tick()
    expect(waiting).toContain('Waiting for you: budget spent, optional work left; R answers it, x cancels it')
    expect(flat(paneText(waiting))).toContain('R raises the budget and runs it on, or stops optional work and runs it to the report.')
    expect(waiting).not.toContain('Not started')
    view.app.stdin.write('R')
    await settle()
    expect(flat(view.frame())).toContain('Budget spent: ~210k of 200k. c raise to 410k · f skip optional work · other key no')
    // y is no answer here: it leaves the run as it is.
    view.app.stdin.write('y')
    await settle()
    expect(drive).not.toHaveBeenCalled()
    view.app.stdin.write('R')
    await settle()
    view.app.stdin.write('c')
    await settle()
    expect(drive).toHaveBeenLastCalledWith(run.id, { budget: { continue: 410_000 } })
    view.app.stdin.write('R')
    await settle()
    view.app.stdin.write('f')
    await settle()
    expect(drive).toHaveBeenLastCalledWith(run.id, { budget: 'finish' })
    view.close()
  })

  it('R asks once per repository before a run\'s PR code runs: n runs it without recording, y records it, then it asks no more (#185)', async () => {
    const run = seedActive(dbFile, root)
    const lite = seedActive(dbFile, root, { head: 'h-lite', level: 'lite' })
    const view = watch(run, SIZES[0])
    const drive = vi.fn(async () => 'running' as const)
    view.source.drive = drive
    const question = view.source.prCodeQuestion!
    await view.start()
    await view.tick()
    const R = async () => {
      view.app.stdin.write('R')
      await settle()
      view.app.stdin.write('y')
      await settle()
      return flat(view.frame())
    }
    expect(await R()).toContain("CONFIRM y allow · n run without · other key no · Run PR code unsandboxed on this machine?")
    expect(question(run.id)).toBe("Reviews in repo will install the PR's dependencies, run its tests and, where the project says how, start its app on your machine, outside any sandbox. Allow for this repository?")
    expect(drive).not.toHaveBeenCalled()
    view.app.stdin.write('x')
    await settle()
    expect(drive).not.toHaveBeenCalled()
    await R()
    view.app.stdin.write('n')
    await settle()
    expect(drive).toHaveBeenCalledTimes(1)
    expect(question(run.id)).toBeDefined()
    expect(prCodeAcknowledged(root)).toBe(false)
    await R()
    view.app.stdin.write('y')
    await settle()
    expect(drive).toHaveBeenCalledTimes(2)
    expect(question(run.id)).toBeUndefined()
    expect(prCodeAcknowledged(root)).toBe(true)
    // A Lite run runs no PR code: it never asks.
    expect(question(lite.id)).toBeUndefined()
    view.close()
  })

  it('is not said of a headless run', async () => {
    const run = seedActive(dbFile, root, { mode: 'headless' })
    const view = watch(run, SIZES[0])
    await view.start()
    expect(await view.tick()).not.toContain('Not started')
    view.close()
  })
})

describe('a run nobody moves', () => {
  it('says so after two hours with no stage running, and points at the keys that finish or cancel it', async () => {
    const run = seedActive(dbFile, root)
    step(dbFile, run, 'begin', 'plan')
    step(dbFile, run, 'done', 'plan')
    const view = watch(run, SIZES[0])
    await view.start()
    expect(await view.tick()).not.toContain('Nothing has happened')
    later(3 * 60 * 60)
    const quiet = paneText(await view.tick())
    expect(quiet).toContain('Nothing has happened for 3h')
    expect(quiet).toContain('F finishes it once its report is done; x cancels it, keeping its work.')
    expect(quiet).not.toContain('R copies')
    view.close()
  })
})

describe('run progress entry points', () => {
  it('opens an active run, and the newest run of a PR, in progress; the picker lists active runs first', async () => {
    const finished = seedRun(dbFile, root, withoutSummary(codeReview()), { head: 'h1' })
    const active = seedActive(dbFile, root, { head: 'h2' })
    const { source } = sourceWith()
    try {
      expect(source.active().map((r) => [r.id, r.state])).toEqual([[active.id, 'active']])
      expect(initialRun(source.recent(), active.id, source.active())).toBe(active.id)
      expect(initialRun(source.recent(), '7', source.active())).toBe(active.id)
      expect(initialRun(source.recent(), undefined, source.active())).toBe(finished.id)
      expect(source.progress(finished.id).run.state).toBe('finished')
    } finally {
      source.close()
    }
    const { source: picking } = sourceWith()
    const app = render(<App source={picking} size={SIZES[0]} />)
    await settle()
    const picker = stripVTControlCharacters(app.lastFrame() ?? '')
    expect(picker).toMatchSnapshot('picker with an active run')
    // One review of PR 7, its two runs merged, still going.
    expect(picker).toMatch(/Still going 1[\s\S]*PR #7\s+2 runs/)
    expect(picker).not.toContain('Finished')
    app.stdin.write('\r')
    await settle()
    // Its review opens on the stages of its run still going, named on the tab.
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain(`Stages run ${active.seq} ·`)
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('Not started: nothing runs this review')
    // History, and enter on the run still going (first) follows it again.
    app.stdin.write('r')
    await settle()
    app.stdin.write('\r')
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('Not started: nothing runs this review')
    app.unmount()
    picking.close()
  })

  it('offers only commands a person types: the budget checkpoint is answered in the agent session', () => {
    const user = new Set(COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name))
    for (const action of PROGRESS_ACTIONS) expect(user, action.command).toContain(action.command)
    const budget = COMMAND_REGISTRY.filter((entry) => entry.name === 'budget')
    expect(budget.map((entry) => entry.audience)).toEqual(['agent'])
  })
})

describe('run data in the terminal', () => {
  it('draws escape sequences in stage reasons, failures, dispositions and measurement gaps as nothing', async () => {
    const evil = Object.values(PAYLOADS).join(' ')
    const run = seedActive(dbFile, root, { skip: { nearby: `skipped ${evil}` } })
    step(dbFile, run, 'begin', 'plan')
    step(dbFile, run, 'fail', 'plan', `failed ${evil}`)
    const view = watch(run, SIZES[0], null, async () => ({ used: null, gaps: [`gap ${evil}`] }))
    await view.start()
    const frames = [view.app.lastFrame() ?? '', await view.tick()]
    const db = openDb(dbFile)
    try {
      abandonRun(db, run.key, 'cancelled', `stopped ${evil}`)
    } finally {
      db.close()
    }
    await view.tick()
    frames.push(view.app.lastFrame() ?? '')
    for (const frame of frames) expect(frame).not.toMatch(INJECTED)
    const all = frames.map((frame) => stripVTControlCharacters(frame)).join('\n')
    for (const text of ['skipped', 'failed', 'stopped', 'gap', 'click here']) expect(all).toContain(text)
    view.close()
  })

  it("draws escape sequences in the revert check's saved reason and verdicts as nothing", async () => {
    const evil = Object.values(PAYLOADS).join(' ')
    const frames: string[] = []
    for (const saved of [{ applicable: false, reason: `reason ${evil}` }, { applicable: true, summary: { [`verdict ${evil}`]: 2 } }]) {
      const run = seedActive(dbFile, root, { head: `h${frames.length + 20}` })
      mkdirSync(join(run.root, run.workspace), { recursive: true })
      writeFileSync(join(run.root, run.workspace, 'revert-check.json'), JSON.stringify({ base: 'b', head: run.head, ...saved }))
      const view = watch(run, SIZES[0])
      await view.start()
      frames.push(await view.tick() && (view.app.lastFrame() ?? ''))
      view.close()
    }
    for (const frame of frames) expect(frame).not.toMatch(INJECTED)
    const all = frames.map((frame) => stripVTControlCharacters(frame)).join('\n')
    for (const text of ['not applicable: reason', '2 verdict', 'click here']) expect(all).toContain(text)
  })
})

describe('where the time went (#152)', () => {
  it("ends the status line with setup's and the scripts' time, and shows a retried stage's attempts in its pane", async () => {
    const run = seedActive(dbFile, root)
    const db = openDb(dbFile)
    try {
      recordSpans(db, run.key, [{ name: 'setup', startedAt: new Date(T0 - 40_000).toISOString(), endedAt: new Date(T0).toISOString() }])
    } finally { db.close() }
    step(dbFile, run, 'begin', 'plan')
    later(20)
    step(dbFile, run, 'fail', 'plan', 'the worker stopped')
    later(5)
    step(dbFile, run, 'begin', 'plan')
    later(30)
    const scripted = openDb(dbFile)
    try {
      recordSpans(scripted, run.key, [{ name: 'script/checks', stage: 'plan', attempt: 'x', startedAt: new Date(Date.now() - 3000).toISOString(), endedAt: new Date().toISOString() }])
    } finally { scripted.close() }
    step(dbFile, run, 'done', 'plan')
    const view = watch(run, SIZES[0])
    await view.start()
    const frame = await view.tick()
    fits(frame, SIZES[0])
    expect(frame).toMatch(/· setup 40s · scripts 3s/)
    expect(paneText(frame)).toContain(flat('Attempts 2 · 50s in all'))
    expect(paneText(frame)).toContain(flat('Scripts 3s of it rendering, checking or reading usage'))
    view.close()
  })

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
