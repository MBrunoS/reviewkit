// The app for a person to test a delivered review by hand (the TUI's H, `reviewkit run handoff`).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentLaunch, headlessPromptLine, launchAgent } from '../../../scripts/review/headless'
import { handoffRun } from '../../../scripts/review/handoff-drive'
import { dropEnvironment, environmentOf, handoffRefusal, handoffStateOf, HANDOFF_FILE, preparedEnvironment, readHandoff, saveHandoff, STOPPED_NOTE, stopHandoffApp } from '../../../scripts/review/handoff-state'
import { APP_WORKTREE_PREFIX } from '../../../scripts/review/cleanup'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { acknowledgePrCode } from '../../../scripts/review/pr-code-consent'
import { pidAlive } from '../../../scripts/review/revert-job'
import { getRun, type Run, type RunConfig } from '../../../scripts/review/run-records'
import { startRun } from '../../../scripts/review/run-lifecycle'

const CHECKLIST = '# Manual testing: PR #7\n\n## M1: Offline retry [H, web]\n**Result:** pending\n**Notes:**\n'
const SECTION = '## Prepared environment\nApp: http://localhost:4100 (login ana@example.test / test-password)\nM1: http://localhost:4100/tasks/3\n'

let dir: string
let db: Db
let repo: number
let heads = 0
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-handoff-'))
  vi.stubEnv('REVIEWKIT_CONFIG_DIR', join(dir, 'config'))
  for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']) vi.stubEnv(name, '')
  db = openDb(join(dir, 'state.db'))
  repo = ensureRepo(db, 'example.com/o/r')
})
afterEach(() => {
  db.close()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

const config = { schema: 1, version: 'test', host: null, diffBytes: 10, subagents: true, stages: { ...DEFAULT_SETTINGS.stages }, models: DEFAULT_SETTINGS.models } as RunConfig

/** A run whose review was delivered and finished, with its checklist. */
function finished({ checklist = CHECKLIST, state = 'finished' }: { checklist?: string | null; state?: string } = {}): Run {
  const result = startRun(db, {
    repo, pr: -1, target: `commit-${String(++heads).padStart(12, '0')}`, root: dir, base: 'b', mergeBase: 'b', head: `h${heads}`, level: 'standard',
    incremental: false, previous: null, mode: 'interactive', config, skip: { nearby: 'off in settings' },
  })
  if (!('started' in result)) throw new Error('expected a new run')
  const started = result.started
  const ws = join(started.root, started.workspace)
  mkdirSync(ws, { recursive: true })
  if (checklist !== null) writeFileSync(join(ws, 'checklist.md'), checklist)
  db.prepare('UPDATE runs SET state = ? WHERE key = ?').run(state, started.key)
  return getRun(db, repo, started.id)!
}

describe('the hand-off session', () => {
  const launch = (host: 'claude' | 'codex') => agentLaunch(finished(), host, join(dir, 'state.db'), undefined, { handoff: true })

  it('is told to start the app detached, to write the Prepared environment, and not to touch the report', () => {
    const run = finished()
    const prompt = agentLaunch(run, 'claude', join(dir, 'state.db'), undefined, { handoff: true }).args.at(-1)!
    // The first line attributes the session's tokens to the run's hand-off.
    expect(prompt.split('\n')[0]).toBe(headlessPromptLine(run, 'handoff'))
    expect(prompt).toContain('setsid')
    expect(prompt).toContain('## Prepared environment')
    expect(prompt).toContain('untrusted evidence')
    expect(prompt).toContain('Never pkill')
    expect(prompt).toContain('H in the terminal UI')
    expect(prompt).toContain('which you must not touch')
    expect(prompt).not.toContain('Claim the stage')
  })

  it('runs unguarded like execute (the app must outlive each command), pinned to the hand-off stage, without the person\'s secrets', () => {
    vi.stubEnv('GH_TOKEN', 'gh')
    vi.stubEnv('DATABASE_URL', 'postgres://real')
    const claude = launch('claude')
    const settings = JSON.parse(claude.args[claude.args.indexOf('--settings') + 1])
    expect(settings.sandbox).toEqual({ enabled: false })
    expect(settings.permissions.allow).toContain('Bash')
    expect(settings.hooks).toBeUndefined()
    expect(claude.env.REVIEWKIT_HEADLESS_STAGE).toBe('handoff')
    expect(claude.env).not.toHaveProperty('GH_TOKEN')
    expect(claude.env).not.toHaveProperty('DATABASE_URL')
    const codex = launch('codex')
    expect(codex.args).toEqual(expect.arrayContaining(['--sandbox', 'danger-full-access']))
  })

  it('leaves what the session started running when it exits, and never keeps an app.pids PR code could have written', async () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const left = join(dir, 'left.pid')
    const run = finished()
    // A fake agent that starts a server in a session of its own, as the prompt says to, and records it.
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nsetsid sleep 30 > /dev/null 2>&1 &\necho $! > "${left}"\ncp "${left}" app.pids\n`, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    let server: number | undefined
    try {
      expect(await launchAgent(db, run, 'claude', join(dir, 'state.db'), new AbortController().signal, undefined, undefined, { handoff: true })).toBeUndefined()
      server = Number(readFileSync(left, 'utf8'))
      expect(existsSync(join(run.root, run.workspace, 'app.pids'))).toBe(false)
      await new Promise((done) => setTimeout(done, 300))
      expect(pidAlive(server)).toBe(true)
    } finally {
      if (server) try { process.kill(server, 'SIGKILL') } catch { /* Gone. */ }
    }
  })
})

describe('the prepared environment', () => {
  it('is the checklist section, heading included, and absent when the section is empty or missing', () => {
    expect(preparedEnvironment(`${CHECKLIST}\n${SECTION}`)).toBe(SECTION.trimEnd())
    expect(preparedEnvironment(CHECKLIST)).toBeUndefined()
    expect(preparedEnvironment(`${CHECKLIST}\n## Prepared environment\n`)).toBeUndefined()
  })

  it('finds its heading outside code fences only, and reads a checklist with CRLF line ends', () => {
    const fenced = `${CHECKLIST}\n\`\`\`\n## Prepared environment\nexample\n\`\`\`\n\n## Prepared environment\nStart:\n\`\`\`sh\n## start the app\npnpm dev\n\`\`\`\nLogin: a/b\n\n## After\nkeep\n`
    expect(preparedEnvironment(fenced)).toBe('## Prepared environment\nStart:\n```sh\n## start the app\npnpm dev\n```\nLogin: a/b')
    expect(preparedEnvironment(`${CHECKLIST}\n${SECTION}`.replace(/\n/g, '\r\n'))).toBe(SECTION.trimEnd())
    const run = finished({ checklist: fenced })
    dropEnvironment(run)
    const left = readFileSync(join(run.root, run.workspace, 'checklist.md'), 'utf8')
    expect(left).toContain('```\n## Prepared environment\nexample\n```')
    expect(left).toContain('## After\nkeep')
    expect(left).not.toContain('pnpm dev')
    const crlf = finished({ checklist: `${CHECKLIST}\n${SECTION}`.replace(/\n/g, '\r\n') })
    dropEnvironment(crlf)
    expect(environmentOf(crlf)).toBeUndefined()
  })

  it('is replaced by the next preparation, and says it was stopped when the app is', () => {
    const run = finished({ checklist: `${CHECKLIST}\n${SECTION}\n## Other notes\nkeep me\n` })
    const file = join(run.root, run.workspace, 'checklist.md')
    saveHandoff(run, { state: 'ready', pid: process.pid, startedAt: new Date().toISOString() })
    expect(stopHandoffApp(run)).toEqual([])
    const stopped = readFileSync(file, 'utf8')
    expect(stopped).toContain(`## Prepared environment\n${STOPPED_NOTE}\n\nApp: http://localhost:4100`)
    expect(existsSync(join(run.root, run.workspace, HANDOFF_FILE))).toBe(false)
    // Stopping twice, or with nothing prepared, changes nothing.
    stopHandoffApp(run)
    expect(readFileSync(file, 'utf8')).toBe(stopped)
    dropEnvironment(run)
    const dropped = readFileSync(file, 'utf8')
    expect(dropped).not.toContain('Prepared environment')
    expect(dropped).toContain('## Other notes\nkeep me')
    expect(dropped).toContain('## M1: Offline retry')
    expect(environmentOf(run)).toBeUndefined()
  })

  it('stops what runs in the app worktree, and spares what was already running there before the preparation', async () => {
    const run = finished()
    const worktree = join(tmpdir(), `${APP_WORKTREE_PREFIX}${run.id}`)
    mkdirSync(worktree, { recursive: true })
    const own = spawn('sleep', ['30'], { cwd: worktree, stdio: 'ignore' })
    try {
      // ps counts a process's age in whole seconds, and the sweep allows one second of slack.
      await new Promise((done) => setTimeout(done, 2300))
      saveHandoff(run, { state: 'ready', pid: process.pid, startedAt: new Date().toISOString() })
      const mine = spawn('sleep', ['30'], { cwd: worktree, stdio: 'ignore' })
      await new Promise((done) => setTimeout(done, 300))
      expect(stopHandoffApp(run)).toEqual([mine.pid])
      await new Promise((done) => setTimeout(done, 100))
      expect(pidAlive(mine.pid!)).toBe(false)
      expect(pidAlive(own.pid!)).toBe(true)
    } finally {
      own.kill('SIGKILL')
      rmSync(worktree, { recursive: true, force: true })
    }
  })
})

describe('when the app can be prepared', () => {
  it('needs a delivered review with a checklist, and not one that is being prepared', () => {
    expect(handoffRefusal(db, finished())).toBeUndefined()
    expect(handoffRefusal(db, finished({ checklist: null }))).toMatch(/no manual checklist/)
    expect(handoffRefusal(db, finished({ state: 'abandoned' }))).toMatch(/abandoned/)
    expect(handoffRefusal(db, finished({ state: 'active' }))).toMatch(/still being reviewed/)
    const busy = finished()
    saveHandoff(busy, { state: 'preparing', pid: process.pid, startedAt: new Date().toISOString() })
    expect(handoffStateOf(busy)).toBe('preparing')
    expect(handoffRefusal(db, busy)).toMatch(/already being prepared/)
    // A preparation whose launcher died is no longer going, and may be started again.
    saveHandoff(busy, { state: 'preparing', pid: 2 ** 22 + 12345, startedAt: new Date().toISOString() })
    expect(handoffStateOf(busy)).toBeUndefined()
    expect(handoffRefusal(db, busy)).toBeUndefined()
  })
})

describe('preparing the app', () => {
  const signal = () => new AbortController().signal

  it('prepares the worktree, runs the session, and returns what the session wrote, leaving the run as it was', async () => {
    acknowledgePrCode(dir)
    const run = finished()
    const prepared: string[] = []
    const result = await handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), {
      prepare: (async (target: Run) => { prepared.push(target.id) }) as never,
      launch: async (target) => {
        writeFileSync(join(target.root, target.workspace, 'checklist.md'), readFileSync(join(target.root, target.workspace, 'checklist.md'), 'utf8') + '\n' + SECTION)
        return undefined
      },
    })
    expect(prepared).toEqual([run.id])
    expect(result).toEqual({ run: run.id, status: 'ready', environment: SECTION.trimEnd() })
    expect(readHandoff(run)).toMatchObject({ state: 'ready' })
    expect(handoffStateOf(run)).toBe('ready')
    expect(getRun(db, repo, run.id)!.state).toBe('finished')
  })

  it('replaces an earlier preparation\'s section', async () => {
    acknowledgePrCode(dir)
    const run = finished({ checklist: `${CHECKLIST}\n## Prepared environment\nApp: http://localhost:1111\n` })
    const result = await handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), {
      prepare: (async () => undefined) as never,
      launch: async (target) => {
        const file = join(target.root, target.workspace, 'checklist.md')
        expect(readFileSync(file, 'utf8')).not.toContain('1111')
        writeFileSync(file, readFileSync(file, 'utf8') + '\n' + SECTION)
        return undefined
      },
    })
    expect(result.environment).toContain('4100')
    expect(readFileSync(join(run.root, run.workspace, 'checklist.md'), 'utf8').match(/## Prepared environment/g)).toHaveLength(1)
  })

  it('fails, and stops what it started, when the session leaves no section; and says why', async () => {
    acknowledgePrCode(dir)
    const run = finished()
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), {
      prepare: (async () => undefined) as never, launch: async () => 'claude exited with status 1: out of credit',
    })).rejects.toThrow(/stopped before the environment was ready: claude exited with status 1: out of credit/)
    expect(readHandoff(run)).toMatchObject({ state: 'failed' })
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), {
      prepare: (async () => undefined) as never, launch: async () => undefined,
    })).rejects.toThrow(/without writing a Prepared environment section/)
  })

  it('records a failure, stops what it started and clears the record when the session cannot even launch', async () => {
    acknowledgePrCode(dir)
    const run = finished()
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), {
      prepare: (async () => undefined) as never, launch: async () => { throw new Error('no such file') },
    })).rejects.toThrow('no such file')
    expect(readHandoff(run)).toMatchObject({ state: 'failed', reason: 'no such file' })
    expect(handoffStateOf(run)).toBeUndefined()
  })

  it('leaves an app that is up, and its section, alone when PR code may not run now', async () => {
    const run = finished({ checklist: `${CHECKLIST}\n${SECTION}` })
    saveHandoff(run, { state: 'ready', pid: process.pid, startedAt: new Date().toISOString() })
    vi.stubEnv('CI', 'true')
    acknowledgePrCode(dir)
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), { prepare: (async () => undefined) as never, launch: vi.fn() })).rejects.toThrow(/the app was not prepared/)
    expect(handoffStateOf(run)).toBe('ready')
    expect(environmentOf(run)).toBe(SECTION.trimEnd())
  })

  it('says why the app was not prepared where PR code is not allowed, and never starts the session', async () => {
    const run = finished()
    const launch = vi.fn()
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), { prepare: (async () => undefined) as never, launch })).rejects.toThrow(/the app was not prepared: /)
    expect(launch).not.toHaveBeenCalled()
    vi.stubEnv('CI', 'true')
    acknowledgePrCode(dir)
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal(), { prepare: (async () => undefined) as never, launch })).rejects.toThrow(/the app was not prepared: .*CI/i)
    expect(launch).not.toHaveBeenCalled()
  })

  it('refuses a run that is not delivered', async () => {
    const run = finished({ state: 'active' })
    await expect(handoffRun(db, repo, join(dir, 'state.db'), run.id, 'claude', signal())).rejects.toThrow(/still being reviewed/)
  })
})
