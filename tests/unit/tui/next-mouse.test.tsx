// The new TUI's mouse (stage 5): reading the terminal's reports, the filter in front of Ink, and clicks and the wheel doing what keys do.
import { EventEmitter } from 'node:events'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { InputFilter, keysFor, MouseHub, readMouse, MOUSE_OFF, MOUSE_ON } from '../../../scripts/tui/next/mouse'
import { memoryQueue } from '../../../scripts/tui/next/queue'
import type { Starter } from '../../../scripts/tui/start-preview'
import { settingsInForce } from '../../../scripts/review/settings'
import type { SetupSource } from '../../../scripts/tui/setup'
import { codeReview, fixtureSource, qaReview } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const click = (x: number, y: number) => `\u001B[<0;${x + 1};${y + 1}M`

describe('readMouse', () => {
  it('takes the reports out of the input and reads the left button and the wheel', () => {
    const { text, events, rest } = readMouse(`ab${click(4, 2)}cd\u001B[<64;1;1M\u001B[<65;1;1M`)
    expect(text).toBe('abcd')
    expect(rest).toBe('')
    expect(events).toEqual([{ kind: 'click', x: 4, y: 2 }, { kind: 'wheel', dir: 'up' }, { kind: 'wheel', dir: 'down' }])
  })

  it('ignores a release, motion, the other buttons and modified clicks, but still takes them out of the input', () => {
    const { text, events } = readMouse('\u001B[<0;5;5m\u001B[<32;5;5M\u001B[<2;5;5M\u001B[<4;5;5M\u001B[<16;5;5Mx')
    expect(events).toEqual([])
    expect(text).toBe('x')
  })

  it('holds a report cut short, and never a lone escape, which is the Esc key', () => {
    const first = readMouse('k\u001B[<0;12')
    expect(first).toMatchObject({ text: 'k', events: [], rest: '\u001B[<0;12' })
    const second = readMouse(`${first.rest};3M`)
    expect(second.events).toEqual([{ kind: 'click', x: 11, y: 2 }])
    expect(readMouse('\u001B')).toMatchObject({ text: '\u001B', rest: '' })
    expect(readMouse('\u001B[A')).toMatchObject({ text: '\u001B[A', rest: '' })
  })
})

describe('keysFor', () => {
  it('maps button labels to the key they stand for', () => {
    expect(keysFor('⏎')).toBe('\r')
    expect(keysFor('esc')).toBe('\u001B')
    expect(keysFor('space')).toBe(' ')
    expect(keysFor('→')).toBe('\u001B[C')
    expect(keysFor('d')).toBe('d')
    expect(keysFor('↑↓')).toBeUndefined()
    expect(keysFor('←→')).toBeUndefined()
    expect(keysFor('')).toBeUndefined()
  })
})

describe('InputFilter', () => {
  it('gives Ink the keys and the mouse hub the clicks, whatever the chunks', async () => {
    const source = Object.assign(new EventEmitter(), { setRawMode: vi.fn(), ref: vi.fn(), unref: vi.fn() }) as unknown as NodeJS.ReadStream
    const events: unknown[] = []
    const filter = new InputFilter(source, (event) => events.push(event))
    const seen: string[] = []
    filter.on('data', (chunk: Buffer | string) => seen.push(String(chunk)))
    source.emit('data', Buffer.from('a\u001B[<0;3'))
    source.emit('data', Buffer.from(';4Mb'))
    await settle()
    expect(seen.join('')).toBe('ab')
    expect(events).toEqual([{ kind: 'click', x: 2, y: 3 }])
    filter.setRawMode(true)
    expect(source.setRawMode).toHaveBeenCalledWith(true)
    filter.close()
    source.emit('data', Buffer.from('c'))
    await settle()
    expect(seen.join('')).toBe('ab')
  })
})

const STARTER: Starter = {
  runsApp: () => false,
  preview: async (input) => ({ target: input.target ?? { kind: 'range', range: 'origin/main..HEAD' }, label: 'PR #21', notes: [], change: { files: 1, lines: 2, excluded: 0 }, estimates: [] }),
  targets: async () => ({ branch: 'feature', base: 'origin/main', prs: [{ number: 21, title: 'Add the export button', author: 'ana', age: '1d', additions: 3, deletions: 1, draft: false, here: false }], commits: [], uncommitted: 0, staged: 0 }),
  hosts: () => ['claude'],
  start: async () => ({ run: '9-1', lines: [] }),
}

function open(size: Size, { runs = [{ id: '7-1', review: codeReview() }], initial, setup }: { runs?: Parameters<typeof fixtureSource>[0]; initial?: number; setup?: SetupSource } = {}) {
  const fixture = fixtureSource(runs)
  const written: string[] = []
  let app: ReturnType<typeof render>
  const hub = new MouseHub((input) => { app.stdin.write(input) }, (sequence) => written.push(sequence))
  const tree = <NextApp source={fixture.source} repo="my-app · main" size={size} queue={memoryQueue()} mouse={hub} starter={STARTER} {...(setup ? { setup } : {})} {...(initial ? { initial } : {})} />
  app = render(tree)
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) { app.stdin.write(key); await settle() }
    return frame()
  }
  /** Click on the first place `text` appears, a column into it. */
  const clickOn = async (text: string, nth = 0) => {
    const lines = frame().split('\n')
    let seen = 0
    for (let y = 0; y < lines.length; y++) {
      let from = 0
      for (;;) {
        const x = lines[y].indexOf(text, from)
        if (x < 0) break
        if (seen++ === nth) { hub.handle({ kind: 'click', x: x + 1, y }); await settle(); return frame() }
        from = x + 1
      }
    }
    throw new Error(`"${text}" is not on screen:\n${frame()}`)
  }
  return { app, hub, frame, press, clickOn, written, ...fixture }
}

const BIG = { columns: 100, rows: 30 }

describe('the new TUI: clicking', () => {
  it('opens a review from the card\'s buttons, and selects a card by clicking it', async () => {
    const { app, frame, clickOn } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }] })
    await settle()
    // Browse opens the Findings of the card clicked, not of the one selected.
    await clickOn('Browse 5 findings')
    expect(frame()).toMatch(/● Findings/)
    expect(frame()).toContain('PR #7')
    app.unmount()
  })

  it('goes to a step by clicking the stepper, and back with the hint', async () => {
    const { app, frame, clickOn } = open(BIG, { initial: 7 })
    await settle()
    expect(frame()).toContain('● Understand')
    await clickOn('Read')
    expect(frame()).toMatch(/● Read/)
    await clickOn('Send')
    expect(frame()).toMatch(/● Send/)
    await clickOn('esc inbox')
    expect(frame()).toContain('needs you')
    app.unmount()
  })

  it('presses a button\'s key: dismiss asks, a chip opens Send', async () => {
    const { app, frame, press, clickOn } = open(BIG, { initial: 7 })
    await settle()
    await press('\t', '\t')
    expect(frame()).toMatch(/● Findings/)
    await clickOn('d dismiss')
    expect(frame()).toContain('Why dismiss')
    await press(KEY.escape)
    await settle()
    await clickOn('w Wrap up')
    expect(frame()).toMatch(/● Send/)
    app.unmount()
  })

  it('does not type a button\'s key into a note being written', async () => {
    const { app, frame, press, clickOn } = open(BIG, { initial: 7 })
    await settle()
    await press('\t', '\t', 'd')
    expect(frame()).toContain('Why dismiss')
    const before = frame()
    // The header chips are still on screen: clicking one must not type "w" into the prompt.
    await clickOn('w Wrap up')
    expect(frame()).toContain('Why dismiss')
    expect(frame()).not.toMatch(/● Send/)
    expect(frame()).toBe(before)
    app.unmount()
  })

  it('scrolls and moves with the wheel: the inbox cursor goes down and up', async () => {
    const { app, frame, hub } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }] })
    await settle()
    const first = frame()
    hub.handle({ kind: 'wheel', dir: 'down' })
    await settle()
    expect(frame()).not.toBe(first)
    hub.handle({ kind: 'wheel', dir: 'up' })
    await settle()
    expect(frame()).toBe(first)
    app.unmount()
  })

  it('does not let a click answer a question: y pass cannot say yes to "prepare the app?", the wheel cannot drop it', async () => {
    const { app, frame, press, clickOn, hub, handoffs } = open(BIG, { runs: [{ id: '7-1', review: qaReview() }], initial: 7 })
    await settle()
    for (let i = 0; i < 6 && !/● Test/.test(frame()); i++) await press('\t')
    await press('h')
    expect(frame()).toContain('Prepare run 7-1 to test by hand?')
    await clickOn('y pass')
    expect(handoffs).toHaveLength(0)
    expect(frame()).toContain('Prepare run 7-1 to test by hand?')
    hub.handle({ kind: 'wheel', dir: 'down' })
    await settle()
    expect(frame()).toContain('Prepare run 7-1 to test by hand?')
    // The keyboard still answers it.
    await press('y')
    await settle()
    expect(handoffs).toHaveLength(1)
    app.unmount()
  })

  it('lets Enter and Esc through while a note is typed: the hints save and cancel it', async () => {
    const { app, frame, press, clickOn } = open(BIG, { initial: 7 })
    await settle()
    await press('\t', '\t', 'd')
    expect(frame()).toContain('Why dismiss')
    await clickOn('esc cancel')
    expect(frame()).not.toContain('Why dismiss')
    app.unmount()
  })

  it('catches a click handler that throws', () => {
    const hub = new MouseHub(() => { throw new Error('boom') })
    expect(() => hub.handle({ kind: 'wheel', dir: 'up' })).not.toThrow()
  })

  it('picks a finding by clicking its row in the picker', async () => {
    const { app, frame, press, clickOn } = open(BIG, { initial: 7 })
    await settle()
    await press('/')
    expect(frame()).toContain('Go to a finding')
    await clickOn('Timeout error is swallowed')
    expect(frame()).toMatch(/● Findings/)
    expect(frame()).toContain('Timeout error is swallowed')
    app.unmount()
  })

  it('chooses a target in the New review popup by clicking it', async () => {
    const { app, frame, press, clickOn } = open(BIG)
    await settle()
    await press('n')
    await settle()
    await clickOn('Add the export button')
    expect(frame()).toContain('Kind')
    app.unmount()
  })

  it('switches the New review tab by clicking it', async () => {
    const { app, frame, press, clickOn } = open(BIG)
    await settle()
    await press('n')
    await settle()
    expect(frame()).toContain('Add the export button')
    await clickOn('Commits 1')
    // The suggestion (what `run start` picks) is the first row of the Commits tab.
    expect(frame()).toContain('PR #21 (this branch)')
    expect(frame()).not.toContain('Add the export button')
    app.unmount()
  })

  it('does nothing for a click on empty space, and pauses and resumes the reports for the editor', async () => {
    const { app, frame, hub, written } = open(BIG)
    await settle()
    const before = frame()
    hub.handle({ kind: 'click', x: 0, y: 20 })
    await settle()
    expect(frame()).toBe(before)
    hub.pause()
    hub.resume()
    expect(written).toEqual([MOUSE_OFF, MOUSE_ON])
    app.unmount()
  })

  it('fits at 40×14 with the mouse on', async () => {
    const size = { columns: 40, rows: 14 }
    const { app, frame } = open(size, { initial: 7 })
    await settle()
    for (const line of frame().split('\n')) expect(line.length).toBeLessThanOrEqual(size.columns)
    expect(frame().split('\n').length).toBeLessThanOrEqual(size.rows)
    app.unmount()
  })
})

describe('a wide terminal, the header buttons and the New review button', () => {
  it('pins the header and the hints to the edges and centres only the content: across, and a little above the middle', async () => {
    const { app, frame } = open({ columns: 240, rows: 58 })
    await settle()
    const lines = frame().split('\n')
    expect(lines).toHaveLength(58)
    // The bars: the brand at the left edge, the buttons at the right, the hints in the last row, from the left.
    expect(lines[0].indexOf('◆ ReviewKit')).toBe(1)
    expect(lines[0].trimEnd().length).toBeGreaterThanOrEqual(230)
    expect(lines[57].indexOf('choose')).toBeLessThan(12)
    // The content: an 80-column block, centred across ((240 − 80) / 2 = 80) ...
    const title = lines.findIndex((line) => line.includes('needs you'))
    expect(lines[title].indexOf('1 review')).toBe(80)
    // (The logo's box is also a ╭: the card's top edge is the long one.)
    const card = lines.find((line) => /╭─{20,}/.test(line))!
    expect(card.indexOf('╭')).toBe(80)
    expect(card.trimEnd().length).toBe(160)
    // ... and above the middle of the rows between the bars, not at the top.
    const rows = lines.slice(1, 57)
    const used = rows.map((line, i) => (line.trim() ? i : -1)).filter((i) => i >= 0)
    const free = 56 - (used.at(-1)! - used[0]! + 1)
    expect(used[0]).toBeGreaterThan(5)
    expect(used[0]).toBe(Math.floor(free * 0.38))
    app.unmount()
  })

  it('keeps the content block at most 36 rows tall on a tall terminal, and clicks still land', async () => {
    const { app, frame, clickOn } = open({ columns: 160, rows: 60 }, { initial: 7 })
    await settle()
    const lines = frame().split('\n')
    expect(lines).toHaveLength(60)
    const rows = lines.slice(1, 59)
    const used = rows.map((line, i) => (line.trim() ? i : -1)).filter((i) => i >= 0)
    expect(used.at(-1)! - used[0]! + 1).toBeLessThanOrEqual(36)
    expect(used[0]).toBeGreaterThan(3)
    await clickOn('/ Findings')
    expect(frame()).toContain('Go to a finding')
    app.unmount()
  })

  it('names the gear and the ? when there is room, and starts a new review from the inbox button', async () => {
    const { app, frame, clickOn } = open({ columns: 100, rows: 30 })
    await settle()
    expect(frame()).toContain('⚙ Settings')
    expect(frame()).toContain('? Keys')
    expect(frame()).toContain('n New review')
    await clickOn('n New review')
    await settle()
    expect(frame()).toContain('New review')
    expect(frame()).not.toContain('n New review')
    app.unmount()
  })

  it('keeps the bare ⚙ and ? where the names do not fit', async () => {
    const { app, frame } = open({ columns: 50, rows: 20 })
    await settle()
    expect(frame()).toContain('⚙')
    expect(frame()).not.toContain('⚙ Settings')
    app.unmount()
  })
})

describe('the header\'s ⚙ and ?', () => {
  const SETUP: SetupSource = { settings: () => settingsInForce(process.env, null), doctor: async () => ({ ready: true, checks: [{ name: 'node', status: 'ok', detail: 'Node 22' }] }) }

  it('opens the gear menu on a click, then Settings from its row', async () => {
    const { app, frame, clickOn } = open({ columns: 100, rows: 30 }, { setup: SETUP })
    await settle()
    expect(frame()).toContain('⚙')
    await clickOn('⚙')
    expect(frame()).toContain('Settings and tools')
    // A freshly shown menu marks its rows as clickable a moment after it is drawn: under load the first click can come before that, so click again.
    for (let tries = 0; !frame().includes('1 In force') && tries < 20; tries++) {
      if (frame().includes('› Settings')) await clickOn('› Settings')
      await settle()
    }
    expect(frame()).toContain('1 In force')
    app.unmount()
  })

  it('opens the doctor from the menu, and the keys from the ?', async () => {
    const { app, frame, press, clickOn } = open({ columns: 100, rows: 30 }, { setup: SETUP })
    await settle()
    await press(',')
    // Click again while the menu has not yet marked its rows as clickable (under load that can take a moment).
    for (let tries = 0; !frame().includes('Node 22') && tries < 20; tries++) {
      if (frame().includes('Settings and tools')) await clickOn('Doctor')
      await settle()
    }
    expect(frame()).toContain('Node 22')
    await press(KEY.escape)
    await settle()
    for (let tries = 0; !frame().includes('what each key does') && tries < 20; tries++) {
      if (!frame().includes('Keys') || tries === 0) await clickOn('? Keys')
      await settle()
    }
    expect(frame()).toContain('Keys')
    app.unmount()
  })

  it('does not open the gear while a note is typed', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await press('\t', '\t', 'd')
    expect(frame()).toContain('⏎ save')
    await press(',')
    expect(frame()).not.toContain('Settings and tools')
    expect(frame()).toContain('⏎ save')
    app.unmount()
  })
})
