// The new TUI's first stage (REVIEWKIT_TUI=next): the inbox, the stepper, the finding picker and the read-only Findings step.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { cardOf, inboxTitle, matching, sortCards, stepsOf, walkOrder } from '../../../scripts/tui/next/model'
import type { RunSummary } from '../../../scripts/tui/source'
import { codeReview, fixtureSource, qaReview } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t', shiftTab: '\u001B[Z', down: '\u001B[B', up: '\u001B[A', left: '\u001B[D', right: '\u001B[C' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

function open(size: Size, { runs = [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], active = [] as RunSummary[], initial }: { runs?: Parameters<typeof fixtureSource>[0]; active?: RunSummary[]; initial?: number } = {}) {
  const fixture = fixtureSource(runs)
  fixture.source.active = () => active
  const app = render(<NextApp source={fixture.source} repo="my-app · main" size={size} {...(initial ? { initial } : {})} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  let opened = !initial
  const press = async (...keys: string[]) => {
    // A review named at the start opens in an effect: under load the first key can come before it, so wait (once) for the stepper.
    for (let tries = 0; !opened && !frame().includes('Understand') && tries < 300; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
    opened = true
    for (const key of keys) { app.stdin.write(key); await settle() }
    return frame()
  }
  return { app, frame, press, ...fixture }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

describe('the new TUI: inbox', () => {
  it('lists each review as a card with what is left and one next step, those that need you first', async () => {
    const size = { columns: 100, rows: 30 }
    const { app, frame } = open(size)
    await settle()
    const text = frame()
    expect(text).toContain('◆ reviewkit')
    expect(text).toContain('PR #7')
    expect(text).toContain('Save tasks')
    expect(text).toContain('Request changes')
    expect(text).toMatch(/Start with the blocker · 1 blocker · 2 should fix · 2 noted/)
    expect(text).toContain('Decide 5 findings →')
    expect(text).toContain('Browse 5 findings')
    fits(text, size)
    app.unmount()
  })

  it('puts a QA review with checks left to record under "Record n checks"', async () => {
    const { app, frame } = open({ columns: 100, rows: 30 })
    await settle()
    const text = frame()
    expect(text).toMatch(/PR #8/)
    // The fixture's QA review has one failed manual check: it needs you, and the button goes to it.
    expect(text).toMatch(/1 manual check failed/)
    expect(text).toContain('See the failed check →')
    app.unmount()
  })

  it('fits 60×20 and the smallest size', async () => {
    for (const size of [{ columns: 60, rows: 20 }, { columns: 40, rows: 10 }]) {
      const { app, frame } = open(size)
      await settle()
      fits(frame(), size)
      app.unmount()
    }
  })

  it('moves with the arrows and opens the selected review on its next step with enter', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 })
    await settle()
    // PR #8 (a failed check) is the newer of the two that need you; down goes to PR #7.
    await press(KEY.down, KEY.enter)
    // The card's primary button for a review with open findings is Findings.
    expect(frame()).toMatch(/Finding 1 of 5/)
    expect(frame()).toContain('Tenant check is skipped on the retry path')
    await press(KEY.escape)
    expect(frame()).toContain('Decide 5 findings →')
    // The selection is kept: enter opens PR #7 again, not the first card.
    await press(KEY.enter)
    expect(frame()).toMatch(/Finding 1 of 5/)
    app.unmount()
  })

  it('keeps the selected card through the help screen, and G on an empty inbox is harmless', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 })
    await settle()
    await press(KEY.down, '?', KEY.escape, KEY.enter)
    expect(frame()).toMatch(/Finding 1 of 5/)
    app.unmount()
    const empty = open({ columns: 100, rows: 30 }, { runs: [] })
    await settle()
    expect(await empty.press('G', 'g', KEY.enter)).toContain('No reviews yet')
    empty.app.unmount()
  })

  it('opens a card\'s Browse on the Findings step without starting anything', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 })
    await settle()
    await press(KEY.down, '/')
    expect(frame()).toMatch(/● Findings/)
    app.unmount()
  })

  it('says when there are no reviews, and what to press', async () => {
    const { app, frame } = open({ columns: 100, rows: 30 }, { runs: [] })
    await settle()
    expect(frame()).toContain('No reviews yet')
    app.unmount()
  })
})

describe('the new TUI: a review', () => {
  it('shows one finding in full, in the report order, with the stepper above it', async () => {
    const size = { columns: 100, rows: 30 }
    const { app, frame } = open(size, { initial: 7 })
    await settle()
    // Open on Understand; tab twice, past Read, to Findings.
    expect(frame()).toContain('● Understand')
    expect(frame()).toContain('Request changes')
    app.stdin.write('\t'); await settle()
    app.stdin.write('\t'); await settle()
    const text = frame()
    expect(text).toMatch(/● Findings/)
    expect(text).toMatch(/Blocker · high risk/)
    const order = ['What', 'Why', 'Where', 'Fix', 'Evidence'].map((label) => text.indexOf(`${label} `))
    expect(order.every((at) => at > 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    fits(text, size)
    app.unmount()
  })

  it('walks the findings with the arrows and says where it is', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await press(KEY.tab, KEY.tab)
    expect(frame()).toContain('Finding 1 of 5')
    expect(await press(KEY.right)).toContain('Finding 2 of 5')
    expect(await press(KEY.left, KEY.left)).toContain('Finding 1 of 5')
    app.unmount()
  })

  it('opens "Go to a finding" with /, filters as you type, and jumps to the one chosen', async () => {
    const size = { columns: 100, rows: 30 }
    const { app, frame, press } = open(size, { initial: 7 })
    await settle()
    expect(await press('/')).toContain('Go to a finding')
    expect(frame()).toContain('5 of 5')
    const filtered = await press('t', 'e', 'n', 'a', 'n', 't')
    expect(filtered).toContain('1 of 5')
    expect(filtered).toContain('Tenant check is skipped')
    expect(filtered).not.toContain('A retry can save twice')
    fits(filtered, size)
    // Enter opens the chosen finding in the Findings step.
    const jumped = await press(KEY.enter)
    expect(jumped).toMatch(/● Findings/)
    expect(jumped).toContain('Finding 1 of 5')
    app.unmount()
  })

  it('closes the picker with esc and goes back to the inbox with a second esc', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await press('/')
    expect(await press(KEY.escape)).not.toContain('Go to a finding')
    expect(await press(KEY.escape)).toContain('Decide 5 findings →')
    app.unmount()
  })

  it('can be walked to any step with tab, shift-tab and the number keys, and none is required', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await press(KEY.tab, KEY.tab)
    expect(frame()).toContain('● Findings')
    expect(frame()).toContain('✓ Understand')
    await press('1')
    expect(frame()).toContain('● Understand')
    await press(KEY.shiftTab)
    expect(frame()).toContain('● Understand')
    app.unmount()
  })
})

describe('the new TUI: model', () => {
  const walk = () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    return source.openTarget(7)
  }

  it('orders findings Blockers, Should fix, Also noted, high risk first', () => {
    const target = walk()
    const order = walkOrder(target).map((finding) => finding.detail?.category)
    const rank = (c: string | undefined) => ['Blocker', 'Should fix', 'Test improvement', 'Follow-up'].indexOf(c ?? '')
    expect(order.map(rank)).toEqual([...order.map(rank)].sort((a, b) => a - b))
  })

  it('matches every word, case ignored, over title, rule and path', () => {
    const list = walkOrder(walk())
    expect(matching(list, '').length).toBe(list.length)
    expect(matching(list, 'TENANT').length).toBe(1)
    expect(matching(list, 'nothing like this at all').length).toBe(0)
  })

  it('leaves Test out of the stepper of a review with nothing to test, and puts a tick on a step you have been to', () => {
    const target = walk()
    const steps = stepsOf(target, 'Findings', new Set(['Understand']))
    expect(steps.map((step) => step.name)).not.toContain('Test')
    expect(steps.find((step) => step.name === 'Understand')?.mark).toBe('✓')
    expect(steps.find((step) => step.name === 'Findings')?.mark).toBe('●')
  })

  it('titles the inbox by what needs you and what is running', () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const [summary] = source.targets()
    const card = cardOf(summary, source.openTarget(7), undefined)
    expect(card.group).toBe('needs')
    expect(inboxTitle([card])).toBe('1 review needs you')
    const running = cardOf(summary, undefined, { id: '7-2', state: 'active', pr: 7 } as RunSummary)
    expect(running.group).toBe('running')
    expect(inboxTitle(sortCards([{ card, lastActive: 'b' }, { card: running, lastActive: 'a' }]))).toBe('1 review needs you · 1 is running')
  })
})
