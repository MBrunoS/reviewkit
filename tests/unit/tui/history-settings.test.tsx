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
import { App, type Size } from '../../../scripts/tui/app'
import { KEYS, type HelpScreen } from '../../../scripts/tui/components/Help'
import { runLevelText } from '../../../scripts/tui/history'
import { SETTINGS_ACTIONS } from '../../../scripts/tui/screens/Settings'
import { doctorInChild, DOCTOR_TIMEOUT_MS, openSetup, type DoctorResult, type SetupSource } from '../../../scripts/tui/setup'
import type { RunSummary } from '../../../scripts/tui/source'
import type { Starter } from '../../../scripts/tui/start-preview'
import { codeReview, fixtureSource, type FixtureRun, INJECTED, paneText, PAYLOADS, qaReview } from './fixtures'
import { GIT_ENV, seedGit, useEnv } from './git-seed'

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]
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

function open(size: Size, { setup = fixtureSetup(), initial = true, starter, copied = [] }: { setup?: SetupSource; initial?: boolean; starter?: Starter; copied?: string[] } = {}) {
  const { source } = fixtureSource([{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }, ACTIVE])
  const app = render(<App source={source} setup={setup} starter={starter} initial={initial ? { pr: 7 } : undefined} size={size} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
    }
    return frame()
  }
  return { app, frame, press, setup }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

afterEach(() => vi.restoreAllMocks())

describe.each(SIZES)('history at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('lists the runs still going, then the finished reviews, with status\'s columns, a filter and its keys', async () => {
    const { app, frame, press } = open(size, { initial: false })
    await settle()
    const frames: Record<string, string> = { list: frame() }
    frames.moved = await press('j')
    frames.filtered = await press('/', 'q', 'a', KEY.enter)
    frames.help = await press('?')
    frames.closed = await press(KEY.escape)
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    expect(frames.list).toContain('reviewkit  history')
    expect(frames.list).toMatch(/Still going 1[\s\S]*Finished 2/)
    // A row per target: what was reviewed, its runs, the latest run's level and where it stands; the review still going first.
    expect(frames.list.indexOf('PR #9')).toBeLessThan(frames.list.indexOf('PR #7'))
    expect(frames.list).toMatch(/PR #8\s+1 run\s+standard QA/)
    // The selected review's runs, as its timeline, are in the pane under the list, where there is room.
    if (size.rows >= 24) expect(frames.list).toContain('run 1 · deep · running · ccccccc')
    expect(frames.filtered).toContain('PR #8')
    expect(frames.filtered).not.toContain('PR #7')
    expect(frames.help).toContain('Keys: History')
    expect(frames.help).toMatch(/s\s+settings and doctor, read-only/)
    // Closing the help keeps the filter.
    expect(frames.closed).toContain('/qa')
    app.unmount()
  })
})

describe.each(SIZES)('settings and doctor at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('shows the settings in force, then runs the doctor when its tab opens', async () => {
    let finish: (result: DoctorResult) => void = () => {}
    const setup = fixtureSetup(() => new Promise((resolve) => { finish = resolve }))
    const { app, frame, press } = open(size, { setup })
    await settle()
    const frames: Record<string, string> = { settings: await press('s') }
    expect(setup.doctor).not.toHaveBeenCalled()
    frames.settingsEnd = await press('G')
    frames.doctorRunning = await press('2')
    expect(setup.doctor).toHaveBeenCalledTimes(1)
    finish(DOCTOR)
    await settle()
    frames.doctor = frame()
    // At 60×20 the summary is below the fold, after one check per installed agent (#161).
    frames.doctorEnd = await press('G')
    frames.help = await press('?')
    await press(KEY.escape)
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    // A path has no spaces to wrap at: it is cut across rows.
    expect(paneText(frames.settings).replace(/ /g, '')).toContain('/home/reviewer/.config/reviewkit/settings.json')
    expect(frames.settings).toMatch(/✓ Nearby\s+runs/)
    expect(paneText(frames.settingsEnd)).toContain('reviewkit settings set --json')
    expect(frames.doctorRunning).toContain('Running reviewkit doctor')
    expect(frames.doctor).toMatch(/✗ gh\s+gh 2\.60\.0, not logged in/)
    expect(frames.doctor).toContain('run `gh auth login`')
    expect(frames.doctor).toMatch(/✓ Claude\s+your Claude plan \(signed in, pro\)/)
    expect(paneText(frames.doctorEnd)).toContain('1 problem to fix before a review')
    expect(frames.help).toContain('Keys: Settings and doctor')
    // esc goes to the sidebar; without one (under 80 columns), back to the report it was opened from.
    expect(await press(KEY.escape)).toContain(size.columns >= 80 ? ' NAV ' : 'Request changes')
    app.unmount()
  })
})

describe('moving between the screens', () => {
  const size = SIZES[0]

  it('reaches history and settings from each other and from the report, and esc goes to the sidebar', async () => {
    const { app, press } = open(size)
    await settle()
    expect(await press('r')).toContain('reviewkit  history')
    expect(await press('s')).toContain('Optional stages')
    // esc from settings: the sidebar; esc again: back to settings.
    expect(await press(KEY.escape)).toContain(' NAV ')
    expect(await press(KEY.escape)).toContain('Optional stages')
    // r: history, which still marks the report it came from.
    const history = await press('r')
    expect(history).toContain('reviewkit  history')
    expect(history).toContain('· viewing')
    // And from history back to the report.
    expect(await press(KEY.enter)).toContain('Request changes')
    // In the report esc leaves the details pane first, then goes to the sidebar.
    expect(await press(KEY.enter, KEY.escape)).toContain('Request changes')
    expect(await press(KEY.escape)).toContain(' NAV ')
    app.unmount()
  })

  it('offers no settings key without a setup source', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const app = render(<App source={source} size={size} />)
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).not.toContain('s settings')
    app.stdin.write('s')
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('reviewkit  history')
    // Help lists only the keys that work here: no settings, and no new review without a starter.
    app.stdin.write('?')
    await settle()
    const help = stripVTControlCharacters(app.lastFrame() ?? '')
    expect(help).toContain('Keys: History')
    expect(help).not.toContain('settings and doctor')
    expect(help).not.toContain('start a new review')
    app.unmount()
  })

  it('opens ? on every screen, lists only that screen\'s keys, and leaves the screen as it was', async () => {
    const starter: Starter = { runsApp: () => false, preview: () => new Promise(() => {}) }
    const { app, press } = open(size, { starter })
    await settle()
    const report = await press('?')
    expect(report).toContain('Keys: Review')
    expect(report).toMatch(/f\s+file issue/)
    expect(await press(KEY.escape)).toContain('Request changes')
    await press('r')
    expect(await press('?')).toContain('Keys: History')
    await press(KEY.escape, 'n')
    const start = await press('?')
    expect(start).toContain('Keys: Start a review')
    expect(start).not.toMatch(/f\s+finding file/)
    expect(await press('?')).toContain('What do you want to review?')
    await press(KEY.escape, 's')
    expect(await press('?')).toContain('Keys: Settings and doctor')
    expect(await press('q')).toContain('Optional stages')
    app.unmount()
  })

  it('lists each key for a screen that has it, and every screen has ?, esc and q', () => {
    const screens: HelpScreen[] = ['history', 'report', 'progress', 'start', 'settings']
    for (const screen of screens) {
      const keys = KEYS.filter((key) => key.on.includes(screen)).map((key) => key.keys)
      for (const always of ['?', 'esc', 'q, Ctrl-C']) expect(keys, screen).toContain(always)
    }
    for (const key of KEYS) expect(key.on.length, key.keys).toBeGreaterThan(0)
  })
})

describe('copying with c and C', () => {
  it('copies the selected review and the list in history', async () => {
    const copied: string[] = []
    const { app, press } = open(SIZES[0], { initial: false, copied })
    await settle()
    expect(await press('c')).toContain('copied the review of PR #9')
    expect(copied[0]).toBe(['PR #9 · no report yet', 'run 1 · deep · running · ccccccc · Nov 22 08:15', ''].join('\n'))
    expect(await press('C')).toContain('copied 3 reviews')
    expect(copied[1].trimEnd().split('\n')).toHaveLength(3)
    expect(copied[1]).toMatch(/^PR #9 · 1 run · deep · running · no report yet · Nov 22 08:15\nPR #8 · 1 run · standard QA · finished · ✓ done · Nov 21 09:00\nPR #7 · 1 run · standard · finished · 5 open/)
    // As filtered.
    await press('/', 'q', 'a', KEY.enter, 'C')
    expect(copied[2]).toMatch(/^PR #8 · 1 run · standard QA · finished · ✓ done · Nov 21 09:00\n$/)
    app.unmount()
  })

  it('shows the newest thing done to each run, and through what, in the review\'s timeline (#158)', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const acted = { ...source, targets: () => source.targets().map((target) => ({ ...target, runs: target.runs.map((run) => ({ ...run, lastAction: { text: 'posted the report', via: 'Codex', at: '2026-11-21T10:00:00.000Z' } })) })) }
    const copied: string[] = []
    const app = render(<App source={acted} size={SIZES[0]} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('Nov 20 10:00 · posted the report via')
    app.stdin.write('c')
    await settle()
    expect(copied[0]).toMatch(/\nrun 1 · standard · finished · \w{7} · 5 findings · Nov 20 10:00 · posted the report via Codex\n$/)
    app.unmount()
  })

  it('copies a setting as path = value, the settings in force as reviewkit settings prints them, and the doctor\'s report', async () => {
    const copied: string[] = []
    const user = settingsInForce({ REVIEWKIT_CONFIG_DIR: '/home/reviewer/.config/reviewkit' }, null)
    const setup = fixtureSetup()
    const { loadSettings } = await import('../../../scripts/review/settings')
    setup.user = () => loadSettings({ REVIEWKIT_CONFIG_DIR: '/nonexistent/reviewkit' })
    setup.save = vi.fn()
    const { app, press } = open(SIZES[0], { setup, copied })
    await settle()
    // Stages: the first setting, changed and not saved yet.
    await press('s', ' ')
    expect(await press('c')).toMatch(/copied stages\.\w+/)
    expect(copied[0]).toMatch(/^stages\.\w+ = (true|false)  \(not saved\)\n$/)
    expect(await press('C')).toContain('copied the stages settings')
    expect(copied[1].split('\n')[0]).toBe(copied[0].trimEnd())
    expect(copied[1].trimEnd().split('\n').length).toBeGreaterThan(4)
    // In force: c and C both copy what reviewkit settings prints.
    await press('5', 'c')
    expect(JSON.parse(copied[2])).toEqual(JSON.parse(JSON.stringify(user)))
    // Doctor: what reviewkit doctor prints, once it has run; c doesn't run it again.
    await press('6')
    expect(await press('C')).toContain('copied the doctor\'s report')
    expect(copied[3]).toBe(`${doctorText(DOCTOR.checks)}\n`)
    expect(setup.doctor).toHaveBeenCalledTimes(1)
    app.unmount()
  })
})

describe('ctrl-n', () => {
  const starter: Starter = { runsApp: () => false, preview: () => new Promise(() => {}) }

  it('starts a new review from history, a review and settings, and esc comes back', async () => {
    const { app, frame, press } = open(SIZES[0], { starter })
    await settle()
    // From the review.
    expect(await press('\u000e')).toContain('What do you want to review?')
    // ctrl-n in the wizard does nothing more.
    expect(await press('\u000e')).toContain('What do you want to review?')
    expect(await press(KEY.escape)).toContain('Request changes')
    // From history.
    await press('r')
    expect(await press('\u000e')).toContain('What do you want to review?')
    expect(await press(KEY.escape)).toContain('reviewkit  history')
    // From settings.
    await press('s')
    expect(await press('\u000e')).toContain('What do you want to review?')
    // ? lists it, and the palette has it.
    await press(KEY.escape, 'r', '?')
    expect(frame()).toMatch(/ctrl-n\s+start a new review, from any screen/)
    await press(KEY.escape, '\u0010')
    expect(frame()).toMatch(/Start a new review\s+n/)
    await press(KEY.escape)
    app.unmount()
  })

  it('asks once first when settings have changes unsaved, from the screen and from its ?', async () => {
    const setup = fixtureSetup()
    const { loadSettings } = await import('../../../scripts/review/settings')
    setup.user = () => loadSettings({ REVIEWKIT_CONFIG_DIR: '/nonexistent/reviewkit' })
    setup.save = vi.fn()
    const { app, press } = open(SIZES[0], { setup, starter })
    await settle()
    await press('s', ' ')
    const asked = await press('\u000e')
    expect(asked).toContain('unsaved')
    expect(asked).not.toContain('What do you want to review?')
    expect(await press('\u000e')).toContain('What do you want to review?')
    app.unmount()

    const again = open(SIZES[0], { setup, starter })
    await settle()
    await again.press('s', ' ', '?')
    expect(await again.press('\u000e')).not.toContain('What do you want to review?')
    again.app.unmount()
  })

  it('is text in a filter, and offers nothing without a starter', async () => {
    const { app, frame, press } = open(SIZES[0], { starter, initial: false })
    await settle()
    await press('/', '\u000e')
    expect(frame()).toContain('reviewkit  history')
    app.unmount()

    const none = open(SIZES[0])
    await settle()
    expect(await none.press('\u000e')).toContain('Request changes')
    await none.press('\u0010')
    expect(none.frame()).toMatch(/Start a new review\s+\(no review can start here\)/)
    await none.press(KEY.escape, '?')
    expect(none.frame()).not.toContain('ctrl-n')
    none.app.unmount()
  })

  it('goes back to where it came from below 80 columns, where there is no sidebar', async () => {
    const { app, press } = open({ columns: 60, rows: 20 }, { starter })
    await settle()
    await press('r')
    expect(await press('\u000e')).toContain('What do you want to review?')
    expect(await press(KEY.escape)).toContain('reviewkit  history')
    app.unmount()
  })
})

describe('the doctor', () => {
  it('runs again on R, says when it failed, and is stopped when the screen closes', async () => {
    const signals: AbortSignal[] = []
    let calls = 0
    const setup = fixtureSetup((signal) => {
      signals.push(signal!)
      calls += 1
      return calls === 1 ? Promise.reject(new Error('reviewkit doctor didn\'t finish: timed out')) : new Promise(() => {})
    })
    const { app, press } = open(SIZES[0], { setup })
    await settle()
    expect(await press('s', '2')).toContain('reviewkit doctor didn\'t finish: timed out')
    // R only on the doctor's tab; c there copies, and runs nothing.
    await press('1', 'R')
    expect(setup.doctor).toHaveBeenCalledTimes(1)
    await press('2', 'c')
    expect(setup.doctor).toHaveBeenCalledTimes(1)
    expect(await press('R')).toContain('Running reviewkit doctor')
    expect(setup.doctor).toHaveBeenCalledTimes(2)
    expect(signals[1].aborted).toBe(false)
    // Leaving the screen (r: history) stops it.
    await press('r')
    expect(signals[1].aborted).toBe(true)
    app.unmount()
  })

  it('draws no escape sequence from the settings or the doctor', async () => {
    const evil = Object.values(PAYLOADS).join(' ')
    const setup: SetupSource = {
      settings: () => ({ ...settingsInForce({ REVIEWKIT_CONFIG_DIR: `/home/reviewer/${evil}` }, null), rates: `/rates ${evil}` }),
      doctor: async () => ({ ready: false, checks: [{ name: `gh ${evil}`, status: 'fail', detail: `detail ${evil}`, fix: `fix ${evil}` }] }),
    }
    const { app, press } = open(SIZES[0], { setup })
    await settle()
    const frames = [await press('s'), await press('G'), await press('2')]
    await settle()
    frames.push(app.lastFrame() ?? '')
    for (const text of frames) expect(text).not.toMatch(INJECTED)
    expect(stripVTControlCharacters(frames.join('\n'))).toContain('click here')
    app.unmount()
  })

  it('offers only commands a person types', () => {
    const user = new Set(COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name))
    for (const action of SETTINGS_ACTIONS) expect(user, action.command).toContain(action.command)
    expect(user).toContain('settings')
  })
})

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
