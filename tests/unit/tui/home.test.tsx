// Home, the sidebar, the colour mode, the clipboard and the frame's fit: the shell every screen draws in.
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { COMMAND_REGISTRY } from '../../../scripts/review/cli'
import { App, type Size } from '../../../scripts/tui/app'
import { copyText, osc52, saveCopy, type ClipboardDeps } from '../../../scripts/tui/clipboard'
import { filterCommands } from '../../../scripts/tui/components/Palette'
import { finishedText, notificationText, notify, notifySequence } from '../../../scripts/tui/notify'
import { navWidth } from '../../../scripts/tui/components/Shell'
import { HOME_ACTIONS } from '../../../scripts/tui/screens/Home'
import type { RunSummary } from '../../../scripts/tui/source'
import type { Starter } from '../../../scripts/tui/start-preview'
import { colorMode } from '../../../scripts/tui/theme'
import { codeReview, fixtureSource, qaReview } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t', down: '\u001B[B' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

/** A starter that never previews or starts anything: the wizard opens, and that is all these tests need. */
const starter: Starter = {
  runsApp: () => false,
  preview: () => new Promise(() => {}),
}

function open(size: Size, { runs = [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], active = [] as RunSummary[], withStarter = true } = {}) {
  const { source } = fixtureSource(runs)
  source.active = () => active
  const app = render(<App source={source} home starter={withStarter ? starter : undefined} repo="poolproof · main" size={size} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
    }
    return frame()
  }
  return { app, frame, press }
}

/** Every line of a frame fits the width, and the frame the height. */
function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

const selected = (frame: string) => frame.split('\n').find((line) => /› \d  /.test(line)) ?? ''

describe('Home', () => {
  it('says a newer release is out, once the check answers, and says nothing without one', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    source.active = () => []
    const size = { columns: 100, rows: 30 }
    const told = render(<App source={source} home starter={starter} repo="shop · main" size={size} release={async () => 'ReviewKit 0.3.0 is available (you have 0.2.0): run reviewkit update'} />)
    await settle()
    const frame = stripVTControlCharacters(told.lastFrame() ?? '')
    expect(frame).toContain('ReviewKit 0.3.0 is available (you have 0.2.0): run reviewkit update')
    fits(frame, size)
    told.unmount()
    const quiet = render(<App source={source} home starter={starter} repo="shop · main" size={size} release={async () => undefined} />)
    await settle()
    expect(stripVTControlCharacters(quiet.lastFrame() ?? '')).not.toContain('is available')
    quiet.unmount()
  })

  it('opens on its first entry, with the latest report\'s verdict, under the wordmark and the question', async () => {
    const { app, frame } = open({ columns: 100, rows: 30 })
    await settle()
    expect(frame()).toContain('◆ reviewkit  poolproof · main  ›  home')
    expect(frame()).toContain('┏━┓ ┏━╸ ╻ ╻ ╻ ┏━╸ ╻ ╻ ╻┏  ╻ ╺┳╸')
    expect(frame()).toContain('What do you want to do now?')
    expect(selected(frame())).toContain('Start a new review')
    expect(frame()).toMatch(/Open latest report\s+✗ request changes/)
    // No sidebar on Home: it is itself the way to every screen.
    expect(frame()).not.toContain('NAVIGATE')
    app.unmount()
  })

  it('always shows all five, greyed out with why when there is nothing to open, and the cursor passes them by', async () => {
    const going: RunSummary = { id: '9-1', state: 'active', subject: 'PR #9', pr: 9, target: 'pr-9', level: 'deep', codeFindings: true, createdAt: '2026-11-26T10:00:00.000Z', finishedAt: null, findings: 0, head: 'abc' }
    const busy = open({ columns: 100, rows: 30 }, { active: [going] })
    await settle()
    expect(selected(busy.frame())).toContain('Start a new review')
    expect(busy.frame()).toMatch(/PR #9 · deep · since \d\d:\d\d/)
    busy.app.unmount()

    const empty = open({ columns: 100, rows: 30 }, { runs: [] })
    await settle()
    const frame = empty.frame()
    expect(frame).toContain('No reviews here yet')
    for (const label of ['Start a new review', 'Follow the running review', 'Open latest report', 'See review history', 'Settings']) expect(frame).toContain(label)
    expect(frame).toMatch(/Follow the running review\s+nothing running/)
    expect(frame).toMatch(/Open latest report\s+no review yet/)
    expect(selected(frame)).toContain('Start a new review')
    // Down passes the two greyed-out entries, and their keys open nothing.
    expect(selected(await empty.press('j'))).toContain('See review history')
    expect(await empty.press('2')).toContain('What do you want to do now?')
    expect(await empty.press('3')).toContain('What do you want to do now?')
    empty.app.unmount()
  })

  it('offers to finish a delivered review waiting for you, with what for, instead of following it (#153)', async () => {
    const waiting: RunSummary = { id: '9-1', state: 'active', subject: 'PR #9', pr: 9, target: 'pr-9', level: 'deep', codeFindings: true, createdAt: '2026-11-26T10:00:00.000Z', finishedAt: null, findings: 0, head: 'abc', waitingFor: 'reviewer', waitingReason: 'the headless draft is ready to finish', deliveredAt: '2026-11-26T10:20:00.000Z' }
    const home = open({ columns: 100, rows: 30 }, { active: [waiting] })
    await settle()
    // No session answers it any more (#158): Home offers to finish it here, with F.
    expect(home.frame()).toMatch(/Finish the review waiting for you\s+PR #9 · the headless/)
    expect(home.frame()).not.toContain('Follow the running review')
    home.app.unmount()
    // Delivered before the CLI recorded why: still waiting for you, at closeout.
    const legacy = open({ columns: 100, rows: 30 }, { active: [{ ...waiting, waitingFor: undefined, waitingReason: undefined }] })
    await settle()
    expect(legacy.frame()).toMatch(/Finish the review waiting for you\s+PR #9 · closeout !/)
    legacy.app.unmount()
    const confirming = open({ columns: 100, rows: 30 }, { active: [{ ...waiting, waitingFor: 'confirmation', waitingReason: 'confirm the estimate', deliveredAt: undefined }] })
    await settle()
    expect(confirming.frame()).toMatch(/Answer the review waiting for you\s+PR #9 · confirm the estimat/)
    confirming.app.unmount()
  })

  it('opens each entry, and comes back to Home: from the sidebar, which esc reaches, or with esc from the start wizard', async () => {
    const { app, press } = open({ columns: 100, rows: 30 })
    await settle()
    expect(await press('3')).toContain('Blockers')
    expect(await press(KEY.escape)).toContain(' NAV ')
    expect(await press('g', KEY.enter)).toContain('What do you want to do now?')
    expect(await press('1')).toContain('What do you want to review?')
    expect(await press(KEY.escape)).toContain('What do you want to do now?')
    expect(await press('4')).toContain('last active first')
    expect(await press(KEY.escape, 'g', KEY.enter)).toContain('What do you want to do now?')
    app.unmount()
  })

  it('offers no new review without a starter', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { withStarter: false })
    await settle()
    expect(frame()).toMatch(/Start a new review\s+no review can start here/)
    expect(frame()).not.toContain('n new review')
    expect(await press('n')).toContain('What do you want to do now?')
    app.unmount()
  })

  it('offers only commands a person types', () => {
    const user = new Set(COMMAND_REGISTRY.filter((entry) => entry.audience === 'user').map((entry) => entry.name))
    for (const action of HOME_ACTIONS) expect(user, action.command).toContain(action.command)
  })
})

describe('the sidebar', () => {
  it('takes the keys with esc, opens a screen with enter, and gives them back with esc', async () => {
    const { app, press } = open({ columns: 100, rows: 30 })
    await settle()
    // The sidebar is on every screen but Home: open the report first.
    await press('3')
    // esc, with nothing left to undo: the sidebar.
    const nav = await press(KEY.escape)
    expect(nav).toContain(' NAV ')
    // From Review down to History, then open it.
    const history = await press('j', KEY.enter)
    expect(history).toContain('last active first')
    expect(history).not.toContain(' NAV ')
    // Back to the report from the sidebar; its tabs are over its list, and l is the next one.
    const guide = await press(KEY.escape, 'k', KEY.enter, 'l')
    expect(guide).toContain('Read closely')
    app.unmount()
  })

  it('folds to icons below 120 columns, and goes below 80', () => {
    expect(navWidth(160)).toBe(26)
    expect(navWidth(128)).toBe(26)
    expect(navWidth(127)).toBe(20)
    expect(navWidth(120)).toBe(20)
    expect(navWidth(119)).toBe(5)
    expect(navWidth(80)).toBe(5)
    expect(navWidth(79)).toBe(0)
  })
})

describe('the command palette', () => {
  it('matches every word, in any order, the label\'s start first', () => {
    const commands = [{ id: 'a', label: 'Go to history' }, { id: 'b', label: 'History of runs' }, { id: 'c', label: 'Copy all findings' }]
    expect(filterCommands(commands, 'history').map((c) => c.id)).toEqual(['b', 'a'])
    expect(filterCommands(commands, 'all copy').map((c) => c.id)).toEqual(['c'])
    expect(filterCommands(commands, '').map((c) => c.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('the colour mode', () => {
  it('is truecolor where the terminal says so, 16 colours otherwise, and REVIEWKIT_TUI_COLOR overrides it', () => {
    expect(colorMode({ COLORTERM: 'truecolor' })).toBe('truecolor')
    expect(colorMode({ COLORTERM: '24bit' })).toBe('truecolor')
    expect(colorMode({})).toBe('16')
    expect(colorMode({ COLORTERM: 'truecolor', REVIEWKIT_TUI_COLOR: '16' })).toBe('16')
    expect(colorMode({ REVIEWKIT_TUI_COLOR: 'truecolor' })).toBe('truecolor')
  })
})

describe('the clipboard', () => {
  const deps = (overrides: Partial<ClipboardDeps> = {}) => {
    const calls = { written: [] as string[], ran: [] as string[], saved: [] as string[] }
    const value: ClipboardDeps = {
      write: (sequence) => { calls.written.push(sequence) },
      run: (command) => { calls.ran.push(command); return false },
      save: (name) => { calls.saved.push(name); return `/tmp/${name}` },
      env: { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
      ...overrides,
    }
    return { value, calls }
  }

  it('writes OSC 52, then gives the text to the first clipboard program that takes it', () => {
    const { value, calls } = deps({ run: (command) => command === 'xclip' })
    expect(copyText('hello', 'x.md', value)).toEqual({ program: 'xclip' })
    expect(calls.written).toEqual([osc52('hello', {})])
    expect(calls.saved).toEqual([])
  })

  it('saves the text to a file when no program takes it', () => {
    const { value, calls } = deps()
    expect(copyText('hello', 'x.md', value)).toEqual({ file: '/tmp/x.md' })
    expect(calls.ran).toEqual(['wl-copy', 'xclip', 'xsel', 'clip.exe'].filter((c) => c !== 'pbcopy' || process.platform === 'darwin'))
  })

  it('wraps OSC 52 for tmux, and sends none to a dumb terminal', () => {
    expect(osc52('hi', {})).toBe('\u001B]52;c;aGk=\u0007')
    expect(osc52('hi', { TMUX: '/tmp/tmux' })).toBe('\u001BPtmux;\u001B\u001B]52;c;aGk=\u0007\u001B\\')
    const { value, calls } = deps({ env: { TERM: 'dumb' } })
    copyText('hi', 'x.md', value)
    expect(calls.written).toEqual([])
  })
})

describe('telling the terminal a review finished', () => {
  const told = (env: Record<string, string | undefined>, isTTY = true) => {
    const written: string[] = []
    notify(finishedText('PR #12'), { write: (s) => written.push(s), isTTY, env })
    return written
  }

  it('rings the bell and sends OSC 9, or OSC 777 to a terminal that reads that instead', () => {
    expect(told({})).toEqual(['\u0007\u001B]9;ReviewKit: review of PR #12 finished\u0007'])
    expect(told({ VTE_VERSION: '7600' })).toEqual(['\u0007\u001B]777;notify;ReviewKit;ReviewKit: review of PR #12 finished\u0007'])
    expect(told({ TERM: 'foot' })[0]).toContain('\u001B]777;notify;')
  })

  it('wraps the notification for tmux, and writes nothing off a terminal or to a dumb one', () => {
    expect(told({ TMUX: '/tmp/tmux' })).toEqual(['\u0007\u001BPtmux;\u001B\u001B]9;ReviewKit: review of PR #12 finished\u0007\u001B\\'])
    expect(told({}, false)).toEqual([])
    // The Linux console parses no OSC: it would draw the text into the frame, so it gets the bell alone.
    expect(told({ TERM: 'linux' })).toEqual(['\u0007'])
    expect(told({ TERM: 'dumb' })).toEqual([])
  })

  it('keeps control characters out of the text, so it can\'t end the sequence or start another', () => {
    const sequence = notifySequence('a\u0007b\u001B]52;c;eA==\u0007\u009Bc\nd', {})
    expect(sequence).toBe('\u0007\u001B]9;a b ]52;c;eA== c d\u0007')
    expect(notificationText('x'.repeat(300))).toHaveLength(200)
    // Cut between characters, never inside a surrogate pair.
    const emoji = notificationText('😀'.repeat(300))
    expect(Array.from(emoji)).toHaveLength(200)
    expect(emoji).toBe(`${'😀'.repeat(199)}…`)
    expect(notifySequence('a;b', { VTE_VERSION: '1' })).toBe('\u0007\u001B]777;notify;ReviewKit;a,b\u0007')
  })
})

describe('the frame', () => {
  it.each([{ columns: 60, rows: 20 }, { columns: 100, rows: 30 }])('fits $columns×$rows on every screen Home opens', async (size) => {
    const { app, frame, press } = open(size)
    await settle()
    fits(frame(), size)
    fits(await press(KEY.enter), size)
    fits(await press(']'), size)
    fits(await press('\u0010'), size)
    fits(await press(KEY.escape, KEY.escape, 'r'), size)
    fits(await press('?'), size)
    app.unmount()
  })
})

describe('the clipboard file', () => {
  it('is saved in a new private directory, never through a file someone else put in the temporary directory', () => {
    const victim = join(mkdtempSync(join(tmpdir(), 'victim-')), 'precious')
    writeFileSync(victim, 'keep me')
    // What someone else could plant at a predictable name.
    const planted = join(tmpdir(), `reviewkit-${process.pid}-findings.md`)
    rmSync(planted, { force: true })
    symlinkSync(victim, planted)
    try {
      const file = saveCopy(`reviewkit-${process.pid}-findings.md`, 'copied')
      expect(readFileSync(victim, 'utf8')).toBe('keep me')
      expect(readFileSync(file, 'utf8')).toBe('copied')
      expect(dirname(file)).not.toBe(tmpdir())
      expect(statSync(dirname(file)).mode & 0o077).toBe(0)
      expect(statSync(file).mode & 0o077).toBe(0)
    } finally {
      rmSync(planted, { force: true })
    }
  })
})
