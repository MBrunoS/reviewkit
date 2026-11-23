import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A hook that runs inside acquireLock after it looked at the newest generation and before it publishes the next, to force an interleaving.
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
import { acquireLock, liveJob, REVERT_LOCK, revertLaunch, savedResult, waitForExit, type LaunchInput } from '../../../scripts/review/revert-job'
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

  const lockDir = () => join(ws, REVERT_LOCK)
  const owners = () => readdirSync(lockDir()).sort()
  const publish = (generation: number, pid: number, released = false) => {
    mkdirSync(lockDir(), { recursive: true })
    writeFileSync(join(lockDir(), String(generation)), JSON.stringify({ pid }))
    if (released) writeFileSync(join(lockDir(), `${generation}.released`), '')
  }
  const dead = 999_999_999

  it('takes the lock once, names the live holder, and supersedes an owner that died or released it', async () => {
    expect(acquireLock(ws, pinned)).toEqual({ acquired: true })
    expect(liveJob(ws)).toEqual({ pid: process.pid })
    expect(JSON.parse(readFileSync(join(lockDir(), '1'), 'utf8'))).toMatchObject({ pid: process.pid, ...pinned })
    expect(acquireLock(ws, pinned)).toEqual({ pid: process.pid })

    const child = spawn(process.execPath, ['-e', ''])
    await new Promise((done) => child.on('exit', done))
    publish(2, child.pid!)
    expect(liveJob(ws)).toBeUndefined()
    expect(acquireLock(ws, pinned)).toEqual({ acquired: true })
    expect(owners()).toEqual(['1', '2', '3'])

    // A released generation names no owner even when its pid is alive, as a reused pid would be.
    publish(4, process.pid, true)
    expect(liveJob(ws)).toBeUndefined()
    expect(acquireLock(ws, pinned)).toEqual({ acquired: true })
    expect(owners()).toEqual(['1', '2', '3', '4', '4.released', '5'])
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
  })

  // The interleavings below are forced: other contenders run inside the first one's acquireLock, after it looked
  // at the newest generation and before it publishes the next. All run in this process, so a live owner is this pid.
  it('keeps one owner when contenders that saw the same dead owner publish in any order', () => {
    publish(1, dead)
    const seen: ReturnType<typeof acquireLock>[] = []
    beforePublish.run = () => {
      seen.push(acquireLock(ws, pinned))
      seen.push(acquireLock(ws, pinned))
    }
    // The delayed contender saw generation 1 dead too, but generation 2 is taken: it finds the live owner instead.
    expect(acquireLock(ws, pinned)).toEqual({ pid: process.pid })
    expect(seen).toEqual([{ acquired: true }, { pid: process.pid }])
    expect(owners()).toEqual(['1', '2'])
  })

  it('keeps one owner when the lock changes hands more than once while a contender is delayed', () => {
    publish(1, dead)
    let third: ReturnType<typeof acquireLock> | undefined
    beforePublish.run = () => {
      // Generation 2 is taken and released before the delayed contender publishes; a third process takes generation 3.
      publish(2, process.pid, true)
      third = acquireLock(ws, pinned)
    }
    expect(acquireLock(ws, pinned)).toEqual({ pid: process.pid })
    expect(third).toEqual({ acquired: true })
    expect(owners()).toEqual(['1', '2', '2.released', '3'])
  })

  // Several processes race for the lock at the same instant, on a fresh workspace and on one whose owner died.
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

  it('lets exactly one of several racing processes take the lock, and releases it on exit', async () => {
    const results = await race(6)
    expect(results.filter((r) => r === 'acquired')).toHaveLength(1)
    expect(results.filter((r) => r === 'held')).toHaveLength(5)
    expect(owners()).toEqual(['1', '1.released'])

    rmSync(lockDir(), { recursive: true })
    publish(1, dead)
    const again = await race(6)
    expect(again.filter((r) => r === 'acquired')).toHaveLength(1)
    expect(owners()).toEqual(['1', '2', '2.released'])
  }, 30_000)
})
