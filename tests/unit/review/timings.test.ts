// Run timings (#152): spans in run_timings, from setup to each stage attempt, script work,
// the checks and headless sessions, and what status, compare, the stats export, stage yield
// and the analytics page make of them.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pageViews, renderViews } from '../../../scripts/review/analytics'
import { reviewTiming } from '../../../scripts/review/compare'
import { ensureRepo, openDb, SCHEMA_VERSION, type Db } from '../../../scripts/review/db'
import { saveUsageCollection } from '../../../scripts/review/history'
import { recordLifecycle } from '../../../scripts/review/lifecycle'
import { stagesOf, type Run } from '../../../scripts/review/run-records'
import { adoptStage, interruptStages, Refused, stageStep, startRun, type StartRun } from '../../../scripts/review/run-lifecycle'
import { recordForRun } from '../../../scripts/review/revert-check'
import { CSV_COLUMNS, statsCsv, statsExport, statsProblems } from '../../../scripts/review/stats-export'
import {
  recordSpans, runTimings, seconds, SpanBuffer, SpanLog, spansOf, timed, timingLine, timingsOf, type Span,
} from '../../../scripts/review/timings'
import type { UsageCollection } from '../../../scripts/review/usage'
import type { UsageRow } from '../../../scripts/review/attribution'

let dir: string
let db: Db
let repo: number
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-timings-'))
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  vi.useRealTimers()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse('2026-11-27T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()
/** Set the clock `seconds` after T0. */
const clock = (seconds: number) => vi.setSystemTime(T0 + seconds * 1000)

const startFields = (over: Partial<StartRun> = {}): StartRun => ({
  repo, pr: 42, root: dir, base: 'b', mergeBase: 'b', head: 'h1', level: 'standard', incremental: false, previous: null, skip: {}, ...over,
})
const start = (over: Partial<StartRun> = {}, opts: Parameters<typeof startRun>[2] = {}): Run => {
  const result = startRun(db, startFields(over), opts)
  if (!('started' in result)) throw new Error('expected a new run')
  return result.started
}

describe('the run_timings table', () => {
  it('upgrades a schema 24 database, keeping its runs, which read as unmeasured, and deletes spans with their run', () => {
    const run = start()
    db.exec('DROP TABLE run_timings; PRAGMA user_version = 24;')
    db.close()
    db = openDb(join(dir, 'state.db'))
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION })
    expect(SCHEMA_VERSION).toBe(25)
    expect(timingsOf(db, run.key)).toBeNull()
    stageStep(db, run.key, 'begin', 'plan')
    expect(spansOf(db, run.key)).toHaveLength(1)
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_timings').get()).toEqual({ n: 0 })
  })
})

describe('setup spans', () => {
  it('buffers run start\'s steps and writes them with the activation', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    clock(0)
    const timer = new SpanBuffer()
    clock(1)
    timer.step('target')
    clock(3)
    timer.step('diff')
    clock(4)
    timer.step('estimate')
    clock(5)
    timer.step('context')
    clock(8)
    // A step in two parts is one step, its parts summed.
    timer.step('estimate')
    clock(9)
    timer.step('workspace')
    const run = start({}, {
      install() { clock(12); timer.step() },
      spans: () => { clock(13); return timer.close() },
    })
    const timings = timingsOf(db, run.key)!
    expect(timings.setupMs).toBe(13_000)
    expect(timings.setup).toMatchObject({ name: 'setup', startedAt: at(0), endedAt: at(13), elapsedMs: 13_000 })
    expect(timings.setup!.steps.map(({ name, elapsedMs }) => [name, elapsedMs])).toEqual([
      ['target', 2000], ['diff', 1000], ['estimate', 2000], ['context', 3000], ['workspace', 3000],
    ])
    expect(timingLine(timings)).toBe('setup 13.0s (target 2.0s, diff 1.0s, estimate 2.0s, context 3.0s, workspace 3.0s)')
  })

  it('writes none when the start fails, and the run row it reserved stays abandoned with no spans', () => {
    const timer = new SpanBuffer()
    timer.step('target')
    expect(() => start({}, { install() { throw new Error('disk full') }, spans: () => timer.close() })).toThrow('disk full')
    expect(db.prepare('SELECT COUNT(*) AS n FROM run_timings').get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT state FROM runs").get()).toEqual({ state: 'abandoned' })
  })

  it('a run started without spans has no setup time', () => {
    const run = start()
    stageStep(db, run.key, 'begin', 'plan')
    expect(timingsOf(db, run.key)).toMatchObject({ setupMs: null, setup: null, scriptMs: null })
  })
})

describe('setup from run start\'s arguments', () => {
  it('opens an args step at the start time, ended by the first planned step', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    clock(5)
    const timer = new SpanBuffer(T0, 'args')
    timer.step('target')
    clock(6)
    expect(timer.close().map(({ name, startedAt, endedAt }) => [name, startedAt, endedAt])).toEqual([
      ['setup', at(0), at(6)], ['setup/args', at(0), at(5)], ['setup/target', at(5), at(6)],
    ])
  })
})

describe('stage attempts', () => {
  it('keeps every attempt across a retry, while the stage row keeps the last attempt\'s times', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const run = start()
    clock(10)
    stageStep(db, run.key, 'begin', 'plan', undefined, { attempt: 'first' })
    clock(40)
    stageStep(db, run.key, 'fail', 'plan', 'the worker stopped')
    clock(50)
    stageStep(db, run.key, 'begin', 'plan', undefined, { attempt: 'second' })
    clock(70)
    stageStep(db, run.key, 'done', 'plan')
    const { attempts } = timingsOf(db, run.key)!
    expect(attempts.map(({ stage, attempt, elapsedMs, outcome }) => [stage, attempt, elapsedMs, outcome])).toEqual([
      ['plan', 'first', 30_000, 'failed'], ['plan', 'second', 20_000, 'done'],
    ])
    // stages.started_at is the last begin, as reviewTiming, the TUI and the stats export read it.
    expect(stagesOf(db, run.key).find((s) => s.stage === 'plan')).toMatchObject({ startedAt: at(50), endedAt: at(70) })
    expect(timingLine(timingsOf(db, run.key))).toBe('attempts: plan 2')
  })

  it('keeps an adopted stage\'s open span under the new attempt id', () => {
    const run = start()
    stageStep(db, run.key, 'begin', 'plan', undefined, { attempt: 'lost' })
    adoptStage(db, run.key, 'plan', undefined, 'adopted')
    stageStep(db, run.key, 'done', 'plan', undefined, { attempt: 'adopted' })
    expect(timingsOf(db, run.key)!.attempts.map(({ attempt, outcome }) => [attempt, outcome])).toEqual([['adopted', 'done']])
  })

  it('ends a running attempt when the run is interrupted, and a refused step records nothing', () => {
    const run = start()
    stageStep(db, run.key, 'begin', 'plan')
    stageStep(db, run.key, 'begin', 'explain')
    expect(() => stageStep(db, run.key, 'begin', 'plan')).toThrow(Refused)
    interruptStages(db, run.key, 'Coordinator ownership interrupted')
    const { attempts } = timingsOf(db, run.key)!
    expect(attempts.map(({ stage, outcome, endedAt }) => [stage, outcome, endedAt !== null])).toEqual([['plan', 'failed', true], ['explain', 'failed', true]])
  })
})

describe('spans from the scripts and the checks', () => {
  it('times script work, and records a failed outcome when it throws', () => {
    const run = start()
    expect(timed(db, run.key, 'script/render', () => 'rendered', { stage: 'report', attempt: 'a1' })).toBe('rendered')
    expect(() => timed(db, run.key, 'script/checks', () => { throw new Refused('check review failed') }, { stage: 'report', attempt: 'a1' })).toThrow(Refused)
    const { scripts, scriptMs } = timingsOf(db, run.key)!
    expect(scripts.map(({ name, stage, attempt, outcome }) => [name, stage, attempt, outcome])).toEqual([
      ['render', 'report', 'a1', null], ['checks', 'report', 'a1', 'failed'],
    ])
    expect(scriptMs).toEqual(expect.any(Number))
  })

  it('groups the revert check\'s passes, mutation, prepare and headless sessions', () => {
    const log = new SpanLog()
    log.time('revert-check/install', () => {})
    expect(() => log.time('mutation', () => { throw new Error('probe') })).toThrow('probe')
    expect(log.spans.map(({ name, outcome }) => [name, outcome])).toEqual([['revert-check/install', null], ['mutation', 'failed']])

    const span = (name: string, from: number, to: number | null, extra: Partial<Span> = {}): Span => ({ name, startedAt: at(from), endedAt: to === null ? null : at(to), ...extra })
    const timings = runTimings([
      span('revert-check', 0, 100, { outcome: null }),
      span('revert-check/install', 0, 60), span('revert-check/head', 60, 80), span('revert-check/reverted', 80, 100),
      span('mutation', 85, 99),
      // A rerun: its passes are its own.
      span('revert-check', 200, 230, { outcome: 'failed' }), span('revert-check/install', 200, 230),
      span('prepare', 300, 340), span('prepare/install', 305, 340),
      span('session', 400, 500, { stage: 'plan,explain' }), span('session/launch', 400, 401, { stage: 'plan,explain' }),
      span('stage', 412, 450, { stage: 'plan', attempt: 'p' }),
      span('script/usage', 420, 421),
    ])!
    expect(timings.revertCheck.map(({ elapsedMs, outcome, steps }) => [elapsedMs, outcome, steps.map((s) => [s.name, s.elapsedMs])])).toEqual([
      [100_000, null, [['install', 60_000], ['head', 20_000], ['reverted', 20_000]]],
      [30_000, 'failed', [['install', 30_000]]],
    ])
    expect(timings.mutation.map((m) => m.elapsedMs)).toEqual([14_000])
    expect(timings.prepare[0]).toMatchObject({ elapsedMs: 40_000, steps: [{ name: 'install', elapsedMs: 35_000 }] })
    expect(timings.sessions[0]).toMatchObject({ stage: 'plan,explain', elapsedMs: 100_000, firstWorkMs: 12_000, steps: [{ name: 'launch', elapsedMs: 1000 }] })
    expect(timings.scriptMs).toBe(1000)
    expect(timingLine(timings)).toBe('revert check 1m 40s · revert check 30.0s failed · mutation 14.0s · prepare 40.0s · script work 1.0s')
    // One session for all of Phase A names no stages: its first work is the first attempt of any stage after its launch.
    expect(runTimings([
      span('stage', 10, 20, { stage: 'plan' }), span('session', 30, 100), span('session/launch', 30, 31), span('stage', 37, 60, { stage: 'explain' }),
    ])!.sessions[0].firstWorkMs).toBe(7000)
    // A span whose process died before it ended has no time, and counts as unknown, not zero.
    expect(runTimings([span('revert-check', 0, null)])!.revertCheck[0].elapsedMs).toBeNull()
  })
})

describe('the revert check\'s exit listener', () => {
  it('writes only for the run it began for: not once the run is deleted, nor when its key is reused', () => {
    db.close()
    const path = join(dir, 'state.db')
    db = openDb(path)
    const run = start()
    const identity = { key: run.key, id: run.id, createdAt: run.createdAt }
    const spans: Span[] = [{ name: 'revert-check', startedAt: at(0), endedAt: at(1) }]
    expect(recordForRun(path, identity, spans)).toBe(true)
    expect(timingsOf(db, run.key)!.revertCheck).toHaveLength(1)
    // Another run with the same key, after cleanup deleted this one: nothing is written to it.
    db.prepare('DELETE FROM runs WHERE key = ?').run(run.key)
    expect(recordForRun(path, identity, spans)).toBe(false)
    const reused = start({ head: 'h2' })
    db.prepare('UPDATE runs SET key = ? WHERE key = ?').run(run.key, reused.key)
    expect(recordForRun(path, identity, spans)).toBe(false)
    expect(spansOf(db, run.key)).toEqual([])
    // A database that can't be opened (its folder is a file) is no error either.
    expect(recordForRun(join(path, 'state.db'), identity, spans)).toBe(false)
  })
})

describe('durations in the status line', () => {
  it('round to whole seconds before splitting off minutes', () => {
    expect([999, 4200, 59_949, 59_960, 119_600, 3_599_500].map(seconds)).toEqual(['999ms', '4.2s', '59.9s', '1m 00s', '2m 00s', '60m 00s'])
  })
})

describe('reviewTiming', () => {
  const stage = (name: string, from: number, to: number) => ({ stage: name, state: 'done' as const, startedAt: at(from), endedAt: at(to) })
  it('adds setup and script time from the spans, and null without them', () => {
    const stages = [stage('plan', 10, 40), stage('report', 40, 60)]
    expect(reviewTiming(stages)).toMatchObject({ automatedMs: 50_000, setupMs: null, scriptMs: null })
    expect(reviewTiming(stages, [
      { name: 'setup', startedAt: at(0), endedAt: at(8) },
      { name: 'script/render', stage: 'report', startedAt: at(50), endedAt: at(52) },
      { name: 'script/checks', stage: 'report', startedAt: at(55), endedAt: at(58) },
    ])).toMatchObject({ automatedMs: 50_000, setupMs: 8000, scriptMs: 5000 })
  })
})

describe('the stats export and the analytics page', () => {
  const tokens = (input: number) => ({ input, cacheWrite: 0, cacheRead: 0, output: 10 })
  const usage = (rows: { stage: UsageRow['stage']; input: number }[]): UsageCollection => {
    const summaryRows = rows.map(({ stage, input }) => ({ stage, agent: 'claude' as const, model: 'claude-test', calls: 1, tokens: tokens(input) }))
    const total = { calls: rows.length, tokens: { input: rows.reduce((n, r) => n + r.input, 0), cacheWrite: 0, cacheRead: 0, output: 10 * rows.length } }
    return { schema: 1, collectedAt: at(500), phase: 'closeout', summary: { pr: 42, start: at(0), sessions: { claude: 1, codex: 0 }, rows: summaryRows, total }, gaps: [] }
  }

  /** A finished run with a setup span, a retried plan, report script work and usage. */
  function measuredRun(): Run {
    vi.useFakeTimers({ toFake: ['Date'] })
    clock(0)
    const run = start()
    recordSpans(db, run.key, [
      { name: 'setup', startedAt: at(-30), endedAt: at(0) },
      { name: 'setup/diff', startedAt: at(-20), endedAt: at(-10) },
    ])
    const step = (seconds: number, action: Parameters<typeof stageStep>[2], stage: Parameters<typeof stageStep>[3], reason?: string) => {
      clock(seconds)
      stageStep(db, run.key, action, stage, reason, action === 'done' && stage === 'finish' ? { beforeDone: (current) => recordLifecycle(db, current) } : {})
    }
    step(10, 'begin', 'plan')
    step(40, 'fail', 'plan', 'stopped')
    step(50, 'begin', 'plan')
    step(70, 'done', 'plan')
    step(70, 'begin', 'explain')
    step(80, 'done', 'explain')
    step(80, 'begin', 'audit')
    step(90, 'done', 'audit')
    step(90, 'skip', 'execute', 'off')
    step(90, 'skip', 'nearby', 'off')
    step(90, 'begin', 'report')
    recordSpans(db, run.key, [{ name: 'script/render', stage: 'report', attempt: 'r', startedAt: at(100), endedAt: at(104) }])
    step(110, 'done', 'report')
    step(110, 'skip', 'handoff', 'off')
    step(120, 'begin', 'finish')
    step(125, 'done', 'finish')
    saveUsageCollection(db, run.key, usage([{ stage: 'setup', input: 1000 }, { stage: 'plan', input: 5000 }, { stage: 'report', input: 3000 }]))
    return run
  }

  it('carries setup, script and per-attempt time in JSON and CSV, and stays valid', () => {
    measuredRun()
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    const [run] = doc.runs
    expect(run.timing).toMatchObject({ setupMs: 30_000, scriptMs: 4000 })
    expect(run.timings!.setup!.steps).toMatchObject([{ name: 'diff', elapsedMs: 10_000 }])
    expect(run.stages.find((s) => s.stage === 'plan')).toMatchObject({ elapsedMs: 20_000, attempts: 2, attemptsMs: 50_000, scriptMs: null })
    expect(run.stages.find((s) => s.stage === 'report')).toMatchObject({ attempts: 1, scriptMs: 4000 })
    expect(run.stages.find((s) => s.stage === 'execute')).toMatchObject({ attempts: null, attemptsMs: null })

    const runs = statsCsv(doc, 'runs').trim().split('\n').map((line) => line.split(','))
    expect(runs[0].slice(-2)).toEqual(['setup_ms', 'script_ms'])
    expect(runs[1].slice(-2)).toEqual(['30000', '4000'])
    const stages = statsCsv(doc, 'stages').trim().split('\n').map((line) => line.split(','))
    const cell = (row: string[], column: string) => row[(CSV_COLUMNS.stages as readonly string[]).indexOf(column)]
    const plan = stages.find((row) => cell(row, 'stage') === 'plan')!
    expect([cell(plan, 'attempts'), cell(plan, 'attempts_ms'), cell(plan, 'script_ms')]).toEqual(['2', '50000', ''])
    // Setup's usage row keeps its meaning: it has no stage row, so no elapsed time. Run start's time is in setup_ms.
    expect(cell(stages.find((row) => cell(row, 'stage') === 'setup')!, 'elapsed_ms')).toBe('')

    // Stage yield: elapsedMs keeps its meaning (the last attempt; none on setup). timeMs covers every attempt, and
    // run start on the setup row; setupMs is run start's time alone; the report row has its script work.
    const [{ total, stages: rows }] = doc.stageYield!.levels
    expect(rows.find((r) => r.stage === 'setup')).toMatchObject({ elapsedMs: null, timeMs: 30_000, setupMs: 30_000, scriptMs: null })
    expect(rows.find((r) => r.stage === 'plan')).toMatchObject({ elapsedMs: 20_000, timeMs: 50_000, setupMs: null })
    expect(rows.find((r) => r.stage === 'report')).toMatchObject({ elapsedMs: 20_000, timeMs: 20_000, scriptMs: 4000 })
    // plan 20 + explain 10 + audit 10 + report 20 + finish 5 seconds, last attempts; over attempts plan is 50, and setup adds 30.
    expect(total).toMatchObject({ elapsedMs: 65_000, timeMs: 125_000, setupMs: 30_000, scriptMs: 4000 })
  })

  it('reads runs from before timings as unmeasured: null, never zero', () => {
    const run = measuredRun()
    db.prepare('DELETE FROM run_timings WHERE run = ?').run(run.key)
    const doc = statsExport(db, { repo })
    expect(statsProblems(doc)).toEqual([])
    expect(doc.runs[0].timings).toBeNull()
    expect(doc.runs[0].timing).toMatchObject({ setupMs: null, scriptMs: null })
    expect(doc.runs[0].stages.find((s) => s.stage === 'plan')).toMatchObject({ attempts: null, attemptsMs: null, scriptMs: null })
    expect(doc.stageYield!.levels[0].stages.find((r) => r.stage === 'setup')).toMatchObject({ elapsedMs: null, timeMs: null, setupMs: null })
    // Without attempts, the time over attempts is the last attempt's.
    expect(doc.stageYield!.levels[0].stages.find((r) => r.stage === 'plan')).toMatchObject({ elapsedMs: 20_000, timeMs: 20_000 })
    expect(renderViews(pageViews(doc))).toContain('not recorded')
  })

  it('shows per-stage time next to tokens on the analytics page', () => {
    measuredRun()
    const page = renderViews(pageViews(statsExport(db, { repo })))
    const yieldTable = page.slice(page.indexOf('Findings per input token by stage'))
    expect(yieldTable).toMatch(/<th[^>]*>Input tokens<\/th><th[^>]*>Time<\/th><th[^>]*>Script time<\/th>/)
    // Plan: 5k input tokens, 50 s over both attempts, as the tokens are; report: 4 s of script work; setup: run start's 30 s.
    expect(yieldTable).toMatch(/plan<\/t[hd]>.*?5\.0k<\/td><td[^>]*>50\.0 s<\/td><td[^>]*>not recorded<\/td>/s)
    expect(yieldTable).toMatch(/report<\/t[hd]>.*?3\.0k<\/td><td[^>]*>20\.0 s<\/td><td[^>]*>4\.0 s<\/td>/s)
    expect(yieldTable).toMatch(/setup<\/t[hd]>.*?1\.0k<\/td><td[^>]*>30\.0 s<\/td>/s)
  })

  it('rolls time over to minutes instead of showing 60.0 s', () => {
    measuredRun()
    const doc = statsExport(db, { repo })
    const plan = doc.stageYield!.levels[0].stages.find((r) => r.stage === 'plan')!
    plan.timeMs = 59_960
    const page = renderViews(pageViews(doc))
    expect(page).toMatch(/plan<\/t[hd]>.*?5\.0k<\/td><td[^>]*>1\.0 min<\/td>/s)
    expect(page).not.toContain('60.0 s')
  })
})
