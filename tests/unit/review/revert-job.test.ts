import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A hook that runs inside acquireLock between writing the lock and publishing it, to force an interleaving.
const beforePublish = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  const linkSync: typeof fs.linkSync = (from, to) => {
    const run = beforePublish.run
    beforePublish.run = undefined
    run?.()
    return fs.linkSync(from, to)
  }
  return { ...fs, default: { ...fs, linkSync }, linkSync }
})
import { acquireLock, breakStale, liveJob, REVERT_LOCK, revertLaunch, savedResult, waitForExit, type LaunchInput } from '../../../scripts/review/revert-job'
import type { StageRow } from '../../../scripts/review/runs'

const stages = (audit: StageRow['state'], plan: StageRow['state'] = 'pending'): StageRow[] => [{ stage: 'plan', state: plan }, { stage: 'audit', state: audit }]

const input = (over: Partial<LaunchInput> = {}): LaunchInput => ({
  run: { level: 'standard', mode: 'interactive', target: 'pr-42', state: 'active', config: undefined },
  stages: stages('pending'),
  settingOn: true,
  trivialCandidate: false,
  saved: false,
  running: false,
  command: 'reviewkit revert-check 42-1',
  ...over,
})

describe('revertLaunch', () => {
  it('starts the check while the audit is still to come', () => {
    expect(revertLaunch(input())).toEqual({ start: true, command: 'reviewkit revert-check 42-1' })
    expect(revertLaunch(input({ stages: stages('failed') }))).toMatchObject({ start: true })
  })

  it('says why it does not start', () => {
    const reason = (over: Partial<LaunchInput>) => {
      const launch = revertLaunch(input(over))
      expect(launch.start).toBe(false)
      return launch.start ? '' : launch.reason
    }
    const run = input().run
    expect(reason({ run: { ...run, level: 'lite' } })).toBe('Lite runs no revert check')
    expect(reason({ run: { ...run, mode: 'headless' } })).toBe('headless review does not run PR code')
    expect(reason({ run: { ...run, target: 'uncommitted-0123456789ab' } })).toBe('uncommitted work has no commit of its own to revert')
    expect(reason({ settingOn: false })).toBe('turned off in your reviewkit settings')
    expect(reason({ run: { ...run, state: 'finished' } })).toBe('the run is finished')
    for (const state of ['running', 'done', 'skipped'] as const) expect(reason({ stages: stages(state) })).toBe(`the audit is ${state}`)
    expect(reason({ stages: [{ stage: 'plan', state: 'pending' }] })).toBe('the run has no audit')
    expect(reason({ trivialCandidate: true })).toBe('the plan decides the trivial claim first')
    expect(reason({ saved: true })).toBe('a saved result matches the pinned base and head')
    expect(reason({ running: true })).toBe('a revert check is already running')
  })

  it('follows the run\'s pinned choice over today\'s settings', () => {
    const run = input().run
    const pinned = (revertCheck: boolean) => ({ ...run, config: { stages: { revertCheck } } as LaunchInput['run']['config'] })
    expect(revertLaunch(input({ run: pinned(true), settingOn: false }))).toMatchObject({ start: true })
    expect(revertLaunch(input({ run: pinned(false), settingOn: true }))).toMatchObject({ start: false })
  })

  it('starts once the plan has settled a trivial claim and left the audit to come', () => {
    expect(revertLaunch(input({ trivialCandidate: true, stages: stages('pending', 'done') }))).toMatchObject({ start: true })
    expect(revertLaunch(input({ trivialCandidate: true, stages: stages('skipped', 'done') }))).toMatchObject({ start: false })
  })
})

describe('the workspace', () => {
  let ws: string
  beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'reviewkit-revert-job-')) })
  afterEach(() => rmSync(ws, { recursive: true, force: true }))
  const pinned = { base: 'b'.repeat(40), head: 'h'.repeat(40) }
  const save = (name: string, result: object) => writeFileSync(join(ws, name), JSON.stringify(result))

  it('reuses a saved result only for the pinned revisions, and with mutation only a mutation result that did not fail', () => {
    expect(savedResult(ws, pinned, false)).toBe(false)
    save('revert-check.json', { ...pinned, head: 'other' })
    expect(savedResult(ws, pinned, false)).toBe(false)
    save('revert-check.json', { ...pinned, applicable: true })
    expect(savedResult(ws, pinned, false)).toBe(true)
    expect(savedResult(ws, pinned, true)).toBe(false)
    save('mutation-check.json', { ...pinned, applicable: false, failed: true })
    expect(savedResult(ws, pinned, true)).toBe(false)
    save('mutation-check.json', { ...pinned, applicable: true })
    expect(savedResult(ws, pinned, true)).toBe(true)
    writeFileSync(join(ws, 'revert-check.json'), '{ half written')
    expect(savedResult(ws, pinned, false)).toBe(false)
  })

  it('takes the lock once, names the live holder, and replaces a lock whose process died', async () => {
    expect(acquireLock(ws, pinned)).toEqual({ acquired: true })
    expect(liveJob(ws)).toEqual({ pid: process.pid })
    expect(JSON.parse(readFileSync(join(ws, REVERT_LOCK), 'utf8'))).toMatchObject({ pid: process.pid, ...pinned })
    expect(acquireLock(ws, pinned)).toEqual({ pid: process.pid })

    const child = spawn(process.execPath, ['-e', ''])
    await new Promise((done) => child.on('exit', done))
    writeFileSync(join(ws, REVERT_LOCK), JSON.stringify({ pid: child.pid }))
    expect(liveJob(ws)).toBeUndefined()
    expect(acquireLock(ws, pinned)).toEqual({ acquired: true })
    expect(liveJob(ws)).toEqual({ pid: process.pid })
  })

  // Linux only: the child is this process's own, so it stays a zombie until the blocked event loop reaps it,
  // and only /proc tells a zombie from a live process.
  it.runIf(process.platform === 'linux')('waits for a live holder to exit', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'])
    const exited = new Promise((done) => child.on('exit', done))
    const started = Date.now()
    waitForExit(child.pid!, 20)
    expect(Date.now() - started).toBeGreaterThanOrEqual(200)
    await exited
    expect(existsSync(join(ws, REVERT_LOCK))).toBe(false)
  })

  it('never shows a competitor a lock that is not yet complete', () => {
    for (const seedStale of [false, true]) {
      if (seedStale) writeFileSync(join(ws, REVERT_LOCK), JSON.stringify({ pid: 999_999_999, token: 'dead' }))
      let competitor: ReturnType<typeof acquireLock> | undefined
      beforePublish.run = () => { competitor = acquireLock(ws, pinned) }
      expect(acquireLock(ws, pinned)).toEqual({ pid: process.pid })
      expect(competitor).toEqual({ acquired: true })
      expect(readdirSync(ws)).toEqual([REVERT_LOCK])
      rmSync(join(ws, REVERT_LOCK))
    }
  })

  it('breaks a stale lock but puts back a live one that replaced it', () => {
    const path = join(ws, REVERT_LOCK)
    const stale = JSON.stringify({ pid: 999_999_999, token: 'dead' })
    writeFileSync(path, stale)
    breakStale(path, stale)
    expect(existsSync(path)).toBe(false)

    // Another process broke the stale lock first and published its own: ours must survive.
    const live = JSON.stringify({ pid: process.pid, token: 'live' })
    writeFileSync(path, live)
    breakStale(path, stale)
    expect(readFileSync(path, 'utf8')).toBe(live)
    breakStale(path, stale)
    expect(readFileSync(path, 'utf8')).toBe(live)
    expect(readdirSync(ws)).toEqual([REVERT_LOCK])
  })

  // Several processes race for the lock at the same instant, on a fresh workspace and on one with a stale lock.
  // Each holds what it got long enough for the others to look, so exactly one may acquire.
  const race = (contenders: number): Promise<string[]> => {
    const module = resolve(__dirname, '../../../scripts/review/revert-job.ts')
    const at = Date.now() + 1500
    const script = `
      import { acquireLock } from ${JSON.stringify(module)}
      const pause = new Int32Array(new SharedArrayBuffer(4))
      while (Date.now() < ${at}) Atomics.wait(pause, 0, 0, 1)
      const got = acquireLock(${JSON.stringify(ws)}, { base: 'b', head: 'h' })
      process.stdout.write('acquired' in got ? 'acquired' : 'held')
      Atomics.wait(pause, 0, 0, 1000)
    `
    const children = Array.from({ length: contenders }, () => spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] }))
    return Promise.all(children.map((child) => new Promise<string>((done) => {
      let out = ''
      child.stdout!.on('data', (chunk) => { out += chunk })
      child.on('exit', () => done(out))
    })))
  }

  it('lets exactly one of several racing processes take the lock', async () => {
    for (const seedStale of [false, true]) {
      if (seedStale) writeFileSync(join(ws, REVERT_LOCK), JSON.stringify({ pid: 999_999_999, token: 'dead' }))
      const results = await race(6)
      expect(results.filter((r) => r === 'acquired')).toHaveLength(1)
      expect(results.filter((r) => r === 'held')).toHaveLength(5)
      expect(readdirSync(ws)).toEqual([])
    }
  }, 30_000)
})
