// The terminal helpers the TUI relies on: the colour mode, the clipboard, the finished-review notification, the clipboard file.
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import stringWidth from 'string-width'
import { hardWrap } from '../../../scripts/tui/next/send'
import { copyText, osc52, saveCopy, type ClipboardDeps } from '../../../scripts/tui/clipboard'
import { finishedText, notificationText, notify, notifySequence } from '../../../scripts/tui/notify'
import { colorMode } from '../../../scripts/tui/theme'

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

describe('the send preview wraps by what the terminal draws (#158 review)', () => {
  it('keeps every character and never makes a row wider than the pane: wide characters, emoji and tabs', () => {
    const width = 10
    const text = '日本語のテキストです\n👩‍👩‍👧 family 🎉🎉🎉\n\tindented\tcell\n\nend'
    const rows = hardWrap(text, width)
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width)
    // Every character is kept, in order, a tab as the spaces to its next stop of 8.
    const expanded = text.replace('\tindented\tcell', `${' '.repeat(8)}indented${' '.repeat(8)}cell`)
    expect(rows.join('')).toBe(expanded.split('\n').join(''))
    expect(rows.slice(0, 2)).toEqual(['日本語のテ', 'キストです'])
    expect(rows).toContain('')
    expect(rows.some((row) => row.includes('👩‍👩‍👧'))).toBe(true)
    // An odd width never splits a wide character: the row stops short.
    expect(hardWrap('日本語', 5)).toEqual(['日本', '語'])
  })
})
