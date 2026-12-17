import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareApp } from '../../../scripts/review/app-prepare'
import { processesIn, sweepApp } from '../../../scripts/review/app-sweep'
import { processesLeftIn } from './processes'

// The launcher's app preparation (#185) on a throwaway repository: npm install needs nothing from the
// registry when the manifest has no dependencies, so it always runs.
const isolated = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' }
let dir: string
let temp: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'reviewkit-app-prepare-')))
  temp = join(dir, 'tmp')
  mkdirSync(temp)
  vi.stubEnv('TMPDIR', temp)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

/** A repository with one commit holding `files`, and a run for it. */
function repoWith(files: Record<string, string>) {
  const root = join(dir, 'repo')
  mkdirSync(root)
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, ...isolated } }).trim()
  git('init', '--quiet')
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text)
  git('add', '-A')
  git('commit', '-qm', 'head')
  const workspace = '.review/pr-1-run-1'
  mkdirSync(join(root, workspace), { recursive: true })
  return { git, run: { id: '1-1', root, workspace, head: git('rev-parse', 'HEAD') } }
}
const manifest = (postinstall: string) => JSON.stringify({ name: 'app', private: true, scripts: { postinstall } })

describe('prepareApp', () => {
  it("makes the run's pinned worktree and installs with install scripts on, and records it for cleanup", async () => {
    const { run } = repoWith({ 'package.json': manifest('node -e "require(\'fs\').writeFileSync(\'installed.txt\', \'yes\')"') })
    const result = await prepareApp(run, { env: process.env })
    expect(result).toMatchObject({ run: run.id, head: run.head, path: join(temp, `reviewkit-app-${run.id}`), installed: true })
    expect(readFileSync(join(result.path, 'installed.txt'), 'utf8')).toBe('yes')
    expect(JSON.parse(readFileSync(join(run.root, run.workspace, 'app-preparation.json'), 'utf8'))).toEqual(result)
    expect(existsSync(join(run.root, run.workspace, 'app-install.log'))).toBe(true)
  }, 60_000)

  it('reuses its own worktree without installing again, putting back reviewed files the last session changed', async () => {
    const { run } = repoWith({ 'package.json': manifest('node -e "require(\'fs\').appendFileSync(\'count.txt\', \'x\')"') })
    const first = await prepareApp(run, { env: process.env })
    const again = await prepareApp(run, { env: process.env })
    expect(again.path).toBe(first.path)
    expect(readFileSync(join(first.path, 'count.txt'), 'utf8')).toBe('x')
    writeFileSync(join(first.path, 'package.json'), '{}')
    await prepareApp(run, { env: process.env })
    expect(readFileSync(join(first.path, 'package.json'), 'utf8')).toContain('postinstall')
  }, 60_000)

  it('refuses a directory that is not its own worktree', async () => {
    const { run } = repoWith({ 'package.json': manifest('true') })
    mkdirSync(join(temp, `reviewkit-app-${run.id}`))
    await expect(prepareApp(run, { env: process.env })).rejects.toThrow(/not this run's pinned worktree/)
  })

  it('records a failed install instead of failing: the session follows the notes from there', async () => {
    const { run } = repoWith({ 'package.json': manifest('exit 3') })
    const result = await prepareApp(run, { env: process.env })
    expect(result.installed).toBe(false)
    expect(result.limitations.join('\n')).toMatch(/The install failed \(exit \d+\); see app-install\.log/)
    expect(existsSync(result.path)).toBe(true)
  }, 60_000)

  it('stops an install at its ceiling, group and all, and says so', async () => {
    const { run } = repoWith({ 'package.json': manifest('sleep 30') })
    const began = Date.now()
    const result = await prepareApp(run, { env: process.env, ceilingMs: 500 })
    expect(Date.now() - began).toBeLessThan(15_000)
    expect(result.installed).toBe(false)
    expect(result.limitations.join('\n')).toMatch(/timed out after 1 s/)
  }, 60_000)

  it('does not hang on an install script that leaves a daemon holding its output, and stops the daemon', async () => {
    const { run } = repoWith({ 'package.json': manifest('setsid sleep 45 & echo started') })
    const began = Date.now()
    const result = await prepareApp(run, { env: process.env })
    expect(Date.now() - began).toBeLessThan(15_000)
    expect(result.installed).toBe(true)
    // The killed daemon can still be listed for a moment: see processesLeftIn.
    expect(processesLeftIn(result.path)).toEqual([])
  }, 60_000)

  it('records an unsupported packageManager as a limitation instead of failing the preparation', async () => {
    const { run } = repoWith({ 'package.json': JSON.stringify({ name: 'x', packageManager: 'pnpm@9' }) })
    const result = await prepareApp(run, { env: process.env })
    expect(result.installed).toBe(false)
    expect(result.limitations.join('\n')).toMatch(/The install could not start/)
  })

  it('starts a resumed execute from the pinned files again, and from a worktree its tmp dir lost', async () => {
    const { run } = repoWith({ 'package.json': manifest('true'), 'a.txt': 'one' })
    const first = await prepareApp(run, { env: process.env })
    writeFileSync(join(first.path, 'a.txt'), 'changed by the last session')
    expect((await prepareApp(run, { env: process.env })).path).toBe(first.path)
    expect(readFileSync(join(first.path, 'a.txt'), 'utf8')).toBe('one')
    rmSync(first.path, { recursive: true, force: true })
    expect(existsSync((await prepareApp(run, { env: process.env })).path)).toBe(true)
  }, 60_000)

  it('has nothing to install without a package.json, and says the notes cover it', async () => {
    const { run } = repoWith({ 'README.md': 'x' })
    const result = await prepareApp(run, { env: process.env })
    expect(result.installed).toBe(false)
    expect(result.limitations.join('\n')).toMatch(/No root package\.json/)
  })
})

describe('sweepApp', () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  const wait = async (pid: number, until: (alive: boolean) => boolean) => { for (let i = 0; i < 100 && !until(alive(pid)); i++) await new Promise((done) => setTimeout(done, 30)) }

  it("stops what runs in the app worktree, even a daemon in its own session, and nothing else", async () => {
    const app = join(dir, 'app')
    const elsewhere = join(dir, 'elsewhere')
    mkdirSync(app)
    mkdirSync(elsewhere)
    const start = (cwd: string, detached: boolean) => spawn('sleep', ['60'], { cwd, detached, stdio: 'ignore' })
    const inApp = start(app, true)
    const daemon = spawn('setsid', ['sleep', '60'], { cwd: join(app), detached: true, stdio: 'ignore' })
    const outside = start(elsewhere, true)
    try {
      await new Promise((done) => setTimeout(done, 200))
      expect(processesIn(app)).toEqual(expect.arrayContaining([inApp.pid!]))
      const stopped = sweepApp(app)
      expect(stopped).toContain(inApp.pid!)
      await wait(inApp.pid!, (up) => !up)
      expect(alive(inApp.pid!)).toBe(false)
      expect(alive(outside.pid!)).toBe(true)
      // The daemon's own pid is a child of setsid, which may have forked; whatever it left in the directory is gone too.
      expect(processesLeftIn(app).filter((pid) => pid !== inApp.pid)).toEqual([])
    } finally {
      for (const child of [inApp, daemon, outside]) { try { process.kill(-child.pid!, 'SIGKILL') } catch { /* gone */ } try { process.kill(child.pid!, 'SIGKILL') } catch { /* gone */ } }
    }
  })

  it('finds nothing in a directory that is gone, and stops nothing in one nothing runs in', () => {
    expect(processesIn(join(dir, 'missing'))).toEqual([])
    mkdirSync(join(dir, 'idle'))
    expect(sweepApp(join(dir, 'idle'))).toEqual([])
  })

  it('sweeps nothing through a link standing in for the worktree', () => {
    const real = join(dir, 'real')
    mkdirSync(real)
    symlinkSync(real, join(dir, 'link'))
    expect(processesIn(join(dir, 'link'))).toEqual([])
  })

  it("spares a process that was running before the session, and stops the ones started after", async () => {
    const app = join(dir, 'aged')
    mkdirSync(app)
    const before = spawn('sleep', ['60'], { cwd: app, detached: true, stdio: 'ignore' })
    try {
      await new Promise((done) => setTimeout(done, 3_000))
      const since = new Date()
      const after = spawn('sleep', ['60'], { cwd: app, detached: true, stdio: 'ignore' })
      await new Promise((done) => setTimeout(done, 300))
      const stopped = sweepApp(app, since)
      expect(stopped).toContain(after.pid!)
      expect(stopped).not.toContain(before.pid!)
      expect(alive(before.pid!)).toBe(true)
    } finally { try { process.kill(before.pid!, 'SIGKILL') } catch { /* gone */ } }
  }, 20_000)

  it('counts the process whose working directory it is, so the sweep must spare ReviewKit and what started it', () => {
    // sweepApp skips process.pid and its ancestors by name; this only checks what it would otherwise see (never signal the checkout).
    expect(processesIn(process.cwd())).toContain(process.pid)
  })
})
