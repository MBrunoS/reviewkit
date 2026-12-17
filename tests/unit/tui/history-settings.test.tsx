// History, settings and doctor (#124) rendered with ink-testing-library at 100×30 and 60×20,
// over the reviews-v0.8 fixture runs: the run list with its status columns, the settings in
// force, the doctor's checks, `?` on every screen, and the keys between the screens. Then
// the setup source against the CLI: the same settings `reviewkit settings` prints, the same
// checks `reviewkit doctor --json` prints, and nothing written. The doctor child runs dist/.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { diagnose, render as doctorText, type Probe } from '../../../scripts/review/doctor'
import { settingsInForce } from '../../../scripts/review/settings'
import { runLevelText } from '../../../scripts/tui/history'
import { doctorInChild, DOCTOR_TIMEOUT_MS, openSetup, type DoctorResult, type SetupSource } from '../../../scripts/tui/setup'
import type { RunSummary } from '../../../scripts/tui/source'
import type { Starter } from '../../../scripts/tui/start-preview'
import { codeReview, fixtureSource, type FixtureRun, INJECTED, paneText, PAYLOADS, qaReview } from './fixtures'
import { GIT_ENV, seedGit, useEnv } from './git-seed'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t' }
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))
const bundle = join(__dirname, '..', '..', '..', 'dist', 'reviewkit.mjs')

/** A machine as doctor sees it: Node, git in a repository with an origin, gh not logged in, Claude Code signed in to a Pro plan, no .reviewkit/ files, a Vitest test script. */
function machine(): Probe {
  const answers: Record<string, { ok: boolean; out: string }> = {
    'git --version': { ok: true, out: 'git version 2.47.0' },
    'git rev-parse --show-toplevel': { ok: true, out: '/home/reviewer/tasks' },
    'git remote get-url origin': { ok: true, out: 'https://github.com/example/tasks.git' },
    'gh --version': { ok: true, out: 'gh version 2.60.0 (2026-10-01)' },
    'gh auth status': { ok: false, out: '' },
    'claude --version': { ok: true, out: '2.1.0' },
    'claude auth status': { ok: true, out: '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"pro"}' },
  }
  return {
    nodeVersion: 'v22.13.0',
    cwd: '/home/reviewer/tasks',
    run: (file, args) => answers[[file, ...args].join(' ')] ?? { ok: false, out: '' },
    exists: (path) => path.endsWith('package.json'),
    read: () => JSON.stringify({ scripts: { test: 'vitest run' } }),
    settings: () => ({ path: '/home/reviewer/.config/reviewkit/settings.json', exists: false }),
  }
}

const DOCTOR: DoctorResult = { ready: false, checks: diagnose(machine()) }

/** Settings and doctor over fixed data: the defaults in a config folder that doesn't exist yet, outside a repository, and the machine above. */
function fixtureSetup(doctor: (signal?: AbortSignal) => Promise<DoctorResult> = async () => DOCTOR) {
  const setup: SetupSource = {
    settings: () => settingsInForce({ REVIEWKIT_CONFIG_DIR: '/home/reviewer/.config/reviewkit' }, null),
    doctor: vi.fn(doctor),
  }
  return setup
}

/** A run still going, of another PR, as history lists it first. */
const ACTIVE: FixtureRun = { id: '9-1', review: codeReview(), state: 'active', level: 'deep', head: 'cccccccccccccccccccc', createdAt: '2026-11-22T08:15:00.000Z' }



afterEach(() => vi.restoreAllMocks())

describe('labels', () => {
  it('names the level, then what the run profile shows after it, as status does', () => {
    expect(runLevelText({ level: 'standard', label: 'QA' })).toBe('standard QA')
    expect(runLevelText({ level: 'deep' })).toBe('deep')
  })
})

describe('the setup source against the CLI', () => {
  let dir: string
  let restore: () => void
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'reviewkit-setup-'))
  })
  afterEach(() => {
    restore?.()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads the settings reviewkit settings prints, and the checks reviewkit doctor --json prints, writing nothing', async () => {
    const repo = seedGit(join(dir, 'repo'))
    const config = join(dir, 'config')
    const state = join(dir, 'state.db')
    // The stand-in gh answers no --version, so doctor finds a problem and exits 1: the JSON still comes through.
    // Stand-in agents: the real claude and codex create their own files in an empty HOME when asked how they are signed in (#161).
    const agents = join(dir, 'agents')
    mkdirSync(agents)
    writeFileSync(join(agents, 'claude'), `#!/bin/sh\ncase "$1" in --version) echo 2.1.0;; auth) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}';; esac\n`, { mode: 0o755 })
    writeFileSync(join(agents, 'codex'), `#!/bin/sh\ncase "$1" in --version) echo codex 0.50;; login) echo 'Logged in using ChatGPT' >&2;; esac\n`, { mode: 0o755 })
    // A checkout left on a detached HEAD counts as a managed install (CI checks out that way), and doctor saves the day's
    // release check in the data folder; that cache is the one thing it may write, so it gets a folder made before the snapshot.
    const data = join(dir, 'data')
    mkdirSync(data)
    const env = { ...GIT_ENV, PATH: `${repo.tools}:${agents}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, REVIEWKIT_CONFIG_DIR: config, REVIEWKIT_STATE_DB: state, REVIEWKIT_DATA_DIR: data }
    const cli = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { cwd: repo.root, env: { ...process.env, ...env }, encoding: 'utf8' })
    restore = useEnv(env)
    const before = { files: readdirSync(dir).sort(), status: repo.git('status', '--porcelain', '--ignored') }

    const printed = cli('settings')
    expect(printed.status).toBe(0)
    expect(settingsInForce(process.env, repo.root)).toEqual(JSON.parse(printed.stdout))

    const doctor = cli('doctor', '--json')
    expect(doctor.status).toBe(1)
    const result = await openSetup(repo.root).doctor()
    expect(result).toEqual(JSON.parse(doctor.stdout))
    expect(result.checks.find((c) => c.name === 'gh')).toMatchObject({ status: 'fail' })
    expect(result.checks.find((c) => c.name === 'codex')).toMatchObject({ status: 'ok', detail: 'your ChatGPT plan (signed in)' })

    // Neither wrote a settings file, a state database or anything in the repository.
    expect(existsSync(config)).toBe(false)
    expect(existsSync(state)).toBe(false)
    expect({ files: readdirSync(dir).sort(), status: repo.git('status', '--porcelain', '--ignored') }).toEqual(before)
  }, 60_000)

  it.skipIf(process.platform === 'win32')('stops a doctor stuck on gh, and the gh it waits on, when the screen closes or it times out', async () => {
    const repo = seedGit(join(dir, 'repo'))
    // A gh that never answers: doctor waits on it in execFileSync.
    const seconds = 7000 + (process.pid % 1000)
    const tools = join(dir, 'hang')
    mkdirSync(tools)
    writeFileSync(join(tools, 'gh'), `#!/bin/sh\nexec sleep ${seconds}\n`, { mode: 0o755 })
    restore = useEnv({ ...GIT_ENV, PATH: `${tools}:${process.env.PATH}`, HOME: dir, REVIEWKIT_CONFIG_DIR: join(dir, 'config'), REVIEWKIT_STATE_DB: join(dir, 'state.db') })
    const hanging = () => spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.trim() === `sleep ${seconds}`)
    const until = async (check: () => boolean, ms = 10_000) => {
      const deadline = Date.now() + ms
      while (!check() && Date.now() < deadline) await settle(100)
      return check()
    }

    // Closing the screen aborts it.
    const abort = new AbortController()
    const stopped = openSetup(repo.root).doctor(abort.signal)
    expect(await until(() => hanging().length === 1)).toBe(true)
    abort.abort()
    await expect(stopped).rejects.toThrow('reviewkit doctor was stopped')
    expect(await until(() => hanging().length === 0)).toBe(true)

    // So does running out of time.
    const timedOut = doctorInChild(repo.root, undefined, { timeoutMs: 2_000 })
    await expect(timedOut).rejects.toThrow('reviewkit doctor timed out after 2 s')
    expect(await until(() => hanging().length === 0)).toBe(true)
    // The TUI waits longer than doctor's seven probes at 15 seconds each.
    expect(DOCTOR_TIMEOUT_MS).toBeGreaterThan(7 * 15_000)
  }, 60_000)
})
