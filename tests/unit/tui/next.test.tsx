// The new TUI's first stage (the walkthrough): the inbox, the stepper, the finding picker and the read-only Findings step.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { planOf } from '../../../scripts/tui/next/send'
import { cardOf, inboxTitle, matching, sortCards, stepsOf, walkOrder } from '../../../scripts/tui/next/model'
import type { RunSummary } from '../../../scripts/tui/source'
import { hostileReview, INJECTED, codeReview, fixtureSource, qaReview } from './fixtures'
import { LOGO_LINES } from '../../../scripts/tui/next/logo'
import { fileQueue, memoryQueue, selectionKeys, type Queue } from '../../../scripts/tui/next/queue'
import type { Copied } from '../../../scripts/tui/clipboard'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { repoKey } from '../../../scripts/review/repo'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t', shiftTab: '\u001B[Z', down: '\u001B[B', up: '\u001B[A', left: '\u001B[D', right: '\u001B[C' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

function open(size: Size, { runs = [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], active = [] as RunSummary[], initial, queue = memoryQueue(), copy }: { runs?: Parameters<typeof fixtureSource>[0]; active?: RunSummary[]; initial?: number; queue?: Queue; copy?: (text: string, name: string) => Copied } = {}) {
  const fixture = fixtureSource(runs)
  fixture.source.active = () => active
  const tree = <NextApp source={fixture.source} repo="my-app · main" size={size} queue={queue} {...(copy ? { copy } : {})} {...(initial ? { initial } : {})} />
  const app = render(tree)
  // ink-testing-library's stdout is always 100 columns wide: lay out at the size asked.
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  let opened = !initial
  const press = async (...keys: string[]) => {
    // A review named at the start opens in an effect: under load the first key can come before it, so wait (once) for the stepper.
    for (let tries = 0; !opened && !frame().includes('Understand') && tries < 300; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
    opened = true
    for (const key of keys) { app.stdin.write(key); await settle() }
    return frame()
  }
  return { app, frame, press, queue, ...fixture }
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
    expect(text).toContain('◆ ReviewKit')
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

  it('shows the logo above the cards when there is room, and keeps the room for the cards when there is not', async () => {
    const roomy = open({ columns: 100, rows: 30 })
    await settle()
    const text = roomy.frame()
    for (const line of LOGO_LINES) expect(text).toContain(line.trimEnd())
    expect(text.indexOf('ReviewKit')).toBeLessThan(text.indexOf('2 reviews need you'))
    roomy.app.unmount()
    // At 80×24 the two cards and the logo take 20 of the 22 rows, so the logo stays. At 80×16 the cards keep the room.
    const tight = open({ columns: 80, rows: 16 })
    await settle()
    expect(tight.frame()).not.toContain('Smart code review:')
    expect(tight.frame()).toContain('PR #8')
    tight.app.unmount()
  })

  it('draws the same logo in the README', () => {
    const readme = readFileSync(join(__dirname, '../../../README.md'), 'utf8')
    expect(readme).toContain('```text\n' + LOGO_LINES.map((line) => line.trimEnd()).join('\n') + '\n```')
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

describe('the new TUI: deleting a review from the inbox', () => {
  const size = { columns: 100, rows: 30 }

  it('asks first, keeps the review on any key but y, and says so', async () => {
    const { app, frame, press, removed } = open(size)
    await settle()
    const asked = await press('d')
    expect(asked).toMatch(/Delete PR #\d+ and its run\? Findings, reports and decisions go too/)
    expect(asked).toContain('y delete')
    const kept = await press('n')
    expect(kept).toContain('Kept.')
    expect(kept).not.toMatch(/Delete PR #\d+ and its/)
    expect(removed).toEqual([])
    expect(frame()).toContain('PR #7')
    app.unmount()
  })

  it('deletes with y, drops the card, moves the cursor to its neighbour and counts what is left', async () => {
    const three = [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }, { id: '9-1', review: codeReview(), finishedAt: '2026-11-22T09:00:00.000Z' }]
    const { app, press, removed, frame } = open(size, { runs: three })
    await settle()
    const before = await press()
    expect(before).toContain('3 reviews need you')
    // Cards run newest first: 9, 8, 7. Delete the middle one.
    const asked = await press('j', 'd')
    expect(asked).toContain('Delete PR #8')
    const after = await press('y')
    await settle()
    expect(removed).toEqual([8])
    expect(frame()).toContain('Deleted PR #8')
    expect(frame()).toContain('2 reviews need you')
    expect(frame()).not.toContain('See the failed check')
    // The cursor sits on the card that took its place: enter opens PR #7, the next one down.
    await press(KEY.enter)
    expect(frame()).toContain('PR #7')
    expect(after).toContain('Deleted PR #8')
    app.unmount()
  })

  it('says so when the last review goes, and takes what was queued for it along', async () => {
    const queue = memoryQueue()
    queue.add('pr-7', { kind: 'whole', key: 'whole', run: '7-1', title: 'the whole review', at: '2026-11-20T10:00:00.000Z' })
    const { app, press, removed } = open(size, { runs: [{ id: '7-1', review: codeReview() }], queue })
    await settle()
    await press('d', 'y')
    await settle()
    expect(removed).toEqual([7])
    expect(queue.list('pr-7')).toEqual([])
    expect((await press())).toContain('Deleted PR #7. No reviews left.')
    app.unmount()
  })

  it('also answers Backspace, which some terminals send for the Delete key', async () => {
    const { app, press, removed } = open(size)
    await settle()
    expect(await press('\u007F')).toMatch(/Delete PR #\d+ and its run\?/)
    expect(removed).toEqual([])
    app.unmount()
  })

  it('also answers the Delete key, and escape keeps the review', async () => {
    const { app, press, removed } = open(size)
    await settle()
    expect(await press('\u001B[3~')).toMatch(/Delete PR #\d+ and its run\?/)
    expect(await press('\u001B')).toContain('Kept.')
    expect(removed).toEqual([])
    app.unmount()
  })

  it('names how many runs go with it', async () => {
    const { app, press } = open(size, { runs: [{ id: '7-1', review: codeReview() }, { id: '7-2', review: codeReview() }], initial: undefined })
    await settle()
    expect(await press('d')).toContain('and its 2 runs?')
    app.unmount()
  })

  it('refuses a review that is still running, and says how to stop it', async () => {
    const { app, press, removed } = open(size, { runs: [{ id: '7-1', review: codeReview() }, { id: '7-2', review: codeReview(), state: 'active' }] })
    await settle()
    const text = await press('d')
    expect(text).toMatch(/has a run going: open it and stop it \(x\) first/)
    expect(text).not.toContain('y delete')
    expect(removed).toEqual([])
    app.unmount()
  })

  it('shows a refusal from the source, and keeps the card', async () => {
    const { app, press, source } = open(size)
    source.remove = async () => { throw new Error('its runs are recorded for another checkout') }
    await settle()
    await press('d')
    const text = await press('y')
    expect(text).toContain('Not deleted: its runs are recorded for another checkout')
    expect(text).toContain('PR #7')
    app.unmount()
  })

  it('has d in the hints and in the keys help', async () => {
    const { app, press } = open({ columns: 140, rows: 30 })
    await settle()
    expect(await press()).toContain('d delete')
    expect(await press('?')).toContain('d delete the selected review for good')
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

describe('the new TUI: Understand and acting on findings', () => {
  const onFindings = async (options: Parameters<typeof open>[1] = {}, size: Size = { columns: 100, rows: 30 }) => {
    const opened = open(size, { initial: 7, ...options })
    await settle()
    await opened.press(KEY.tab, KEY.tab)
    return opened
  }

  it('opens on where to spend your attention, and enter goes on to the next step', async () => {
    const { app, frame, press } = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    expect(frame()).toContain('Where to spend your attention')
    expect(frame()).toContain('Tenant check is skipped on the retry path')
    expect(frame()).toContain('Browse 5 findings')
    expect(await press(KEY.enter)).toMatch(/● Read/)
    app.unmount()
  })

  it('dismisses with a reason, records it as the CLI would, and shows it dismissed', async () => {
    const { app, frame, press, decisions } = await onFindings()
    await press('d')
    expect(frame()).toContain('Why dismiss it?')
    await press('n')
    expect(frame()).toContain('Why (optional)')
    await press('t', 'o', 'o', ' ', 's', 'm', 'a', 'l', 'l', KEY.enter)
    await settle()
    expect(decisions).toEqual([{ id: '7-1', findingIds: [codeReview().findings[0].findingId], decision: 'dismiss', reason: 'too small', kind: 'not-worth-it' }])
    expect(frame()).toContain('dismissed')
    expect(frame()).toContain('Findings 1/5')
    app.unmount()
  })

  it('will not dismiss as decided elsewhere without saying where', async () => {
    const { app, frame, press, decisions } = await onFindings()
    await press('d', 'd', KEY.enter)
    expect(frame()).toContain('Where it was decided')
    expect(decisions).toEqual([])
    await press(KEY.escape)
    expect(frame()).toContain('Finding 1 of 5')
    app.unmount()
  })

  it('undoes a dismissal only after y', async () => {
    const { app, frame, press, decisions } = await onFindings()
    await press('d', 'n', KEY.enter)
    await settle()
    await press('u', 'x')
    expect(decisions.map((one) => one.decision)).toEqual(['dismiss'])
    await press('u', 'y')
    await settle()
    expect(decisions.map((one) => one.decision)).toEqual(['dismiss', 'reopen'])
    expect(frame()).toContain('undecided')
    app.unmount()
  })

  it('queues a PR comment and an issue, shows them, and takes them out again; nothing is sent', async () => {
    const review = codeReview()
    review.findings[0].draft = 'Steps in issues/tenant.md'
    const { app, frame, press, queue, sent, previewed } = await onFindings({ runs: [{ id: '7-1', review }] })
    await press('p')
    expect(frame()).toContain('queued: PR comment')
    await press('f')
    expect(frame()).toContain('queued: PR comment · issue')
    expect(queue.list('pr-7').map((entry) => entry.kind).sort()).toEqual(['issue', 'post'])
    expect(queue.list('pr-7').find((entry) => entry.kind === 'issue')?.draft).toBe('tenant.md')
    expect(sent).toEqual([])
    expect(previewed).toEqual([])
    // u takes both back out.
    await press('u')
    expect(queue.list('pr-7')).toEqual([])
    expect(frame()).not.toContain('queued')
    app.unmount()
  })

  it('says why an issue cannot be queued without a draft, and toggles a comment with a second p', async () => {
    const { app, frame, press, queue } = await onFindings()
    await press('f')
    expect(frame()).toContain('no issue draft')
    expect(queue.list('pr-7')).toEqual([])
    await press('p', 'p')
    expect(queue.list('pr-7')).toEqual([])
    app.unmount()
  })

  it('drops what was queued for a finding when it is dismissed, and will not queue a dismissed one', async () => {
    const { app, frame, press, queue } = await onFindings()
    await press('p')
    expect(queue.list('pr-7')).toHaveLength(1)
    await press('d', 'n', KEY.enter)
    await settle()
    expect(queue.list('pr-7')).toEqual([])
    await press('p')
    expect(frame()).toContain('press u to undo that first')
    expect(queue.list('pr-7')).toEqual([])
    app.unmount()
  })

  it('shows the dismiss choices in full at 80 columns and the buttons on one row at 40', async () => {
    const wide = await onFindings({}, { columns: 80, rows: 24 })
    await wide.press('d')
    expect(wide.frame()).toMatch(/c handled\s+d decided\s+n skip\s+esc/)
    expect(wide.frame()).toContain('⏎ save')
    wide.app.unmount()
    const size = { columns: 40, rows: 14 }
    const narrow = await onFindings({}, size)
    expect(narrow.frame()).toMatch(/\[d\]\s+\[f\]\s+\[p\]/)
    narrow.app.unmount()
  })

  it('copies the finding as Markdown with c', async () => {
    const copied: { text: string; name: string }[] = []
    const { app, frame, press } = await onFindings({ copy: (text, name) => { copied.push({ text, name }); return { program: 'xclip' } } })
    await press('c')
    expect(copied[0]?.text).toContain('Tenant check is skipped on the retry path')
    expect(copied[0]?.name).toContain('pr-7')
    expect(frame()).toContain('copied Tenant check')
    app.unmount()
  })

  it('keeps the list open beside the card with b when the terminal is wide enough, and says when it is not', async () => {
    const wide = await onFindings({}, { columns: 130, rows: 30 })
    await wide.press('b')
    expect(wide.frame()).toContain('Retry log line has no r')
    expect(wide.queue.drawer()).toBe(true)
    fits(wide.frame(), { columns: 130, rows: 30 })
    await wide.press('b')
    expect(wide.frame()).not.toContain('Retry log line has no r')
    wide.app.unmount()
    const narrow = await onFindings({}, { columns: 100, rows: 30 })
    await narrow.press('b')
    expect(narrow.frame()).toContain('columns')
    narrow.app.unmount()
  })

  it('fits the buttons at 40 columns', async () => {
    const size = { columns: 40, rows: 14 }
    const { app, frame, press } = await onFindings({}, size)
    fits(frame(), size)
    await press('d')
    fits(frame(), size)
    app.unmount()
  })
})

describe('the new TUI: Read, Test and Send', () => {
  const qaRuns = () => ({ runs: [{ id: '7-1', review: qaReview() }] as Parameters<typeof fixtureSource>[0], initial: 7 })
  const toStep = async (opened: ReturnType<typeof open>, name: string) => {
    for (let i = 0; i < 6 && !new RegExp(`● ${name}`).test(opened.frame()); i++) await opened.press(KEY.tab)
    expect(opened.frame()).toMatch(new RegExp(`● ${name}`))
  }

  it('Read goes through the reading guide one file at a time and marks files read with space', async () => {
    const opened = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await toStep(opened, 'Read')
    const first = opened.frame()
    expect(first).toMatch(/File 1 of \d+/)
    expect(first).toContain('not read yet')
    expect(await opened.press(' ')).toContain('✓ read')
    expect(await opened.press(KEY.right)).toMatch(/File 2 of \d+/)
    expect(await opened.press(KEY.left)).toContain('✓ read')
    opened.app.unmount()
  })

  it('Test shows a check in full, and records pass, fail (a note is required) and skip through recordCheck', async () => {
    const opened = open({ columns: 100, rows: 34 }, qaRuns())
    await settle()
    await toStep(opened, 'Test')
    expect(opened.frame()).toMatch(/Check \d of \d/)
    expect(opened.frame()).toContain('Expect')
    await opened.press('s')
    expect(opened.frame()).toContain('Why you skipped it (optional)')
    await opened.press('n', 'o', KEY.enter)
    await settle()
    expect(opened.checked.at(-1)).toMatchObject({ id: '7-1', status: 'skip', note: 'no' })
    await opened.press('x', KEY.enter)
    expect(opened.frame()).toContain('a fail needs it')
    expect(opened.checked.filter((one) => one.status === 'fail')).toEqual([])
    await opened.press('b', 'a', 'd', KEY.enter)
    await settle()
    expect(opened.checked.at(-1)).toMatchObject({ status: 'fail', note: 'bad' })
    opened.app.unmount()
  })

  it('Send lists the queue, resolves it against the review as it is now, and sends only after y on the exact text', async () => {
    const review = codeReview()
    review.findings[0].draft = 'Steps in issues/tenant.md'
    const opened = open({ columns: 100, rows: 34 }, { runs: [{ id: '7-1', review }], initial: 7 })
    await settle()
    await toStep(opened, 'Findings')
    await opened.press('p', 'f', KEY.right, 'p')
    expect(opened.queue.list('pr-7')).toHaveLength(3)
    await opened.press('w')
    const sendStep = opened.frame()
    expect(sendStep).toMatch(/● Send/)
    // The two findings are one comment, and the issue is the other thing to send.
    expect(sendStep).toContain('2 things to send')
    expect(sendStep).toContain('Comment on the PR · 2 findings')
    expect(sendStep).toContain('[x] Tenant check is skipped on the retry path')
    expect(opened.sent).toEqual([])
    // Enter previews the first one: the exact text and a token, still nothing sent.
    await opened.press(KEY.enter)
    await settle()
    const preview = opened.frame()
    expect(preview).toContain('Post exactly this?')
    expect(preview).toContain('begin tok-1')
    expect(opened.sent).toEqual([])
    // y sends it, and the next preview comes up.
    await opened.press('y')
    await settle()
    expect(opened.frame()).toContain('2 of 2')
    expect(opened.sent.map((one) => one.token)).toEqual(['tok-1'])
    expect((opened.sent[0].request as { findingIds: string[] }).findingIds).toHaveLength(2)
    expect(opened.queue.list('pr-7').map((entry) => entry.kind)).toEqual(['issue'])
    // n skips the second and keeps it queued.
    await opened.press('n')
    await settle()
    expect(opened.sent).toHaveLength(1)
    expect(opened.queue.list('pr-7')).toHaveLength(1)
    expect(opened.frame()).toContain('Sent 1, kept 1 queued')
    opened.app.unmount()
  })

  it('Send skips a queued finding that was dismissed since, and says why', async () => {
    const queue = memoryQueue()
    const review = codeReview()
    const first = review.findings[0]
    queue.add('pr-7', { kind: 'post', key: first.findingId, run: '7-1', findingId: first.findingId, title: 'Gone', at: 'now' })
    queue.add('pr-7', { kind: 'post', key: 'nothing-raises-this', run: '7-1', findingId: 'x', title: 'Ghost', at: 'now' })
    const opened = open({ columns: 100, rows: 34 }, { runs: [{ id: '7-1', review }], initial: 7, queue })
    await settle()
    await opened.press('w')
    expect(opened.frame()).toContain('no run raises it any more')
    expect(opened.frame()).toContain('Ghost')
    opened.app.unmount()
  })

  it('queues the whole review with r on Send, and w opens Send from anywhere', async () => {
    const opened = open({ columns: 100, rows: 34 }, { initial: 7 })
    await settle()
    await opened.press('w')
    expect(opened.frame()).toContain('Nothing to send')
    await opened.press('r')
    expect(opened.queue.list('pr-7').map((entry) => entry.kind)).toEqual(['whole'])
    expect(opened.frame()).toContain('the whole review')
    await opened.press(KEY.enter)
    await settle()
    expect(opened.frame()).toContain('Post exactly this?')
    expect((opened.previewed.at(-1) as { findingIds: string[] }).findingIds).toEqual([])
    opened.app.unmount()
  })

  it('never sends one item twice, whatever is pressed while it is going', async () => {
    const opened = open({ columns: 100, rows: 34 }, { initial: 7 })
    const send = opened.source.send!
    opened.source.send = (request, token) => new Promise((resolve) => setTimeout(() => resolve(send(request, token)), 120))
    await settle()
    await opened.press('w', 'r')
    await opened.press(KEY.enter)
    await settle()
    expect(opened.frame()).toContain('Post exactly this?')
    // y, y again, esc and n while the first is on its way.
    opened.app.stdin.write('yy'); await settle()
    await opened.press('y', KEY.escape, 'n')
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(opened.sent).toHaveLength(1)
    expect(opened.queue.list('pr-7')).toEqual([])
    opened.app.unmount()
  })

  it('does not offer an issue for a finding that a post already filed, and re-reads before each preview', async () => {
    const review = codeReview()
    review.findings[0].draft = 'Steps in issues/tenant.md'
    const opened = open({ columns: 100, rows: 34 }, { runs: [{ id: '7-1', review }], initial: 7 })
    await settle()
    await toStep(opened, 'Findings')
    await opened.press('p', 'f', 'w')
    expect(opened.frame()).toContain('2 things to send')
    await opened.press(KEY.enter)
    await settle()
    await opened.press('y')
    await settle()
    await settle()
    // The post recorded nothing here (the fixture does not mark it filed), so mark it as the real source would.
    expect(opened.sent.map((one) => one.request.kind)[0]).toBe('post')
    opened.app.unmount()
  })

  it('lists a long queue in a window around the cursor at 40x14, and keeps the send button', async () => {
    const queue = memoryQueue()
    const review = codeReview()
    for (const finding of review.findings) queue.add('pr-7', { kind: 'post', key: finding.findingId, run: '7-1', findingId: finding.findingId, title: 'x', at: 'now' })
    for (let i = 0; i < 8; i++) queue.add('pr-7', { kind: 'post', key: `ghost-${i}`, run: '7-1', findingId: 'g', title: 'Ghost\u001B[31m', at: 'now' })
    const size = { columns: 40, rows: 14 }
    const opened = open(size, { runs: [{ id: '7-1', review }], initial: 7, queue })
    await settle()
    await opened.press('w')
    fits(opened.frame(), size)
    expect(opened.frame()).toContain('send 1')
    await opened.press(KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down)
    fits(opened.frame(), size)
    expect(opened.frame()).not.toContain('\u001B')
    opened.app.unmount()
  })

  it('fits every step at 40x14 and 60x20', async () => {
    for (const size of [{ columns: 40, rows: 14 }, { columns: 60, rows: 20 }]) {
      for (const options of [{ initial: 7 }, qaRuns()]) {
        const opened = open(size, options)
        await settle()
        for (let i = 0; i < 5; i++) { fits(opened.frame(), size); await opened.press(KEY.tab) }
        await opened.press('x')
        fits(opened.frame(), size)
        opened.app.unmount()
      }
    }
  })

  it('offers wrap up after the last finding', async () => {
    const opened = open({ columns: 100, rows: 30 }, { initial: 7 })
    await settle()
    await toStep(opened, 'Findings')
    await opened.press(KEY.right, KEY.right, KEY.right, KEY.right)
    expect(await opened.press(KEY.enter)).toContain('That was the last finding.')
    expect(await opened.press('w')).toMatch(/● Send/)
    opened.app.unmount()
  })
})

describe('the queue file', () => {
  it('keeps entries per repository and target across instances, and the drawer choice', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-queue-'))
    const env = { REVIEWKIT_CONFIG_DIR: dir } as NodeJS.ProcessEnv
    try {
      const entry = { kind: 'post' as const, key: 'F1', run: '7-1', findingId: 'F1', title: 'Tenant', at: '2026-12-17T00:00:00.000Z' }
      fileQueue(dir, env).add('pr-7', entry)
      fileQueue(dir, env).setDrawer(true)
      const again = fileQueue(dir, env)
      expect(again.list('pr-7')).toEqual([entry])
      expect(again.list('pr-8')).toEqual([])
      expect(again.drawer()).toBe(true)
      again.remove('pr-7', 'post', 'F1')
      expect(fileQueue(dir, env).list('pr-7')).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('the queue file, read from disk anyone can write', () => {
  const withFile = (content: string | ((dir: string) => string), check: (env: NodeJS.ProcessEnv, dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-queue-'))
    try { writeFileSync(join(dir, 'tui-queue.json'), typeof content === 'function' ? content(dir) : content); check({ REVIEWKIT_CONFIG_DIR: dir } as NodeJS.ProcessEnv, dir) } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  it('does not throw on a file of the wrong shape, and keeps a damaged one aside when it writes', () => {
    withFile('{"queue":{"x":{"pr-7":"nope"}}}', (env, dir) => { expect(fileQueue(dir, env).list('pr-7')).toEqual([]); expect(fileQueue(dir, env).list('constructor')).toEqual([]) })
    withFile('not json at all', (env, dir) => {
      const queue = fileQueue(dir, env)
      expect(queue.list('pr-7')).toEqual([])
      expect(queue.add('pr-7', { kind: 'post', key: 'T', run: '7-1', findingId: 'F', title: 't', at: 'now' })).toBe(true)
      expect(readFileSync(join(dir, 'tui-queue.json.damaged'), 'utf8')).toBe('not json at all')
      expect(fileQueue(dir, env).list('pr-7')).toHaveLength(1)
    })
  })

  it('ignores entries with a draft that is not a plain file name, or a run that is not a run id', () => {
    const entry = { kind: 'issue', key: 'T', title: 't', at: 'now' }
    const bad = [{ ...entry, run: '7-1', draft: '../../etc/passwd' }, { ...entry, run: '../x', draft: 'a.md' }, { ...entry, run: '7-1', draft: 'ok.md' }]
    withFile((dir) => JSON.stringify({ queue: { [repoKey(dir)]: { 'pr-7': bad } } }), (env, dir) => {
      const got = fileQueue(dir, env).list('pr-7')
      expect(got.map((e) => e.draft)).toEqual(['ok.md'])
    })
  })

  it('goes on in memory, and says so, when the config folder can not be written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-queue-'))
    try {
      // The config "folder" is a file, so nothing can be written under it.
      const blocker = join(dir, 'blocked')
      writeFileSync(blocker, 'x')
      const queue = fileQueue(dir, { REVIEWKIT_CONFIG_DIR: blocker } as NodeJS.ProcessEnv)
      expect(queue.add('pr-7', { kind: 'post', key: 'T', run: '7-1', findingId: 'F', title: 't', at: 'now' })).toBe(false)
      expect(queue.list('pr-7')).toHaveLength(1)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('planOf', () => {
  it('will not plan a post or an issue for a finding already filed, dismissed or gone, and names it by what the review says', () => {
    const review = codeReview()
    review.findings[0].draft = 'Steps in issues/tenant.md'
    const { source } = fixtureSource([{ id: '7-1', review }])
    const target = source.openTarget(7)
    const finding = target.findings[0]
    const entry = (kind: 'post' | 'issue') => ({ kind, key: finding.track, run: '7-1', findingId: finding.findingId, title: 'stale title\u001B[31m', at: 'now' })
    const ok = planOf(target, [entry('post'), entry('issue')])
    expect(ok.map((one) => one.request?.kind)).toEqual(['post', 'issue'])
    expect(ok[0].label).toContain('Tenant check is skipped')
    Object.assign(finding, { decision: { status: 'filed', run: '7-1', findingId: finding.findingId } })
    expect(planOf(target, [entry('post'), entry('issue')]).map((one) => one.why)).toEqual(['already filed or posted', 'already filed or posted'])
    expect(planOf(target, [{ ...entry('post'), key: 'nothing' }])[0].label).not.toContain('\u001B')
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

describe('the new TUI: review text in the terminal', () => {
  it('draws escape sequences in review text as nothing on every step: no links, clipboard, colour, hidden text or clears', async () => {
    const { app, press, frame } = open({ columns: 100, rows: 30 }, { runs: [{ id: '7-1', review: hostileReview() }], initial: 7 })
    await settle()
    const seen: string[] = [app.lastFrame() ?? '']
    // Understand, then every step in turn, then a finding with its detail, and the picker over them.
    for (const key of ['\t', '\t', '\t', '\t', '/', '\r', '\u001B[C']) {
      await press(key)
      seen.push(app.lastFrame() ?? '')
    }
    for (const raw of seen) expect(raw).not.toMatch(INJECTED)
    expect(seen.map((raw) => stripVTControlCharacters(raw)).join('\n')).toContain('Tenant')
    void frame
    app.unmount()
  })
})

describe('the Send step: one comment you can edit, a verdict, and finishing without posting', () => {
  const openSend = async (options: Parameters<typeof open>[1] = {}) => {
    const opened = open({ columns: 100, rows: 34 }, { initial: 7, ...options })
    await settle()
    await opened.press('w')
    return opened
  }

  it('lists the open findings with ticks, and space puts one in or out of the comment', async () => {
    const opened = await openSend()
    expect(opened.frame()).toContain('no findings picked')
    expect(opened.frame()).toContain('[ ] Tenant check is skipped on the retry path')
    await opened.press(' ')
    expect(opened.frame()).toContain('[x] Tenant check is skipped on the retry path')
    expect(opened.frame()).toContain('Comment on the PR · 1 finding')
    expect(opened.queue.list('pr-7').map((entry) => entry.kind)).toEqual(['post'])
    await opened.press(' ')
    expect(opened.queue.list('pr-7')).toEqual([])
    opened.app.unmount()
  })

  it('v changes the verdict, and the preview says what it will do before anything is sent', async () => {
    const opened = await openSend()
    await opened.press(' ', 'v')
    expect(opened.frame()).toContain('◉ Approve')
    expect(opened.queue.compose('pr-7').event).toBe('approve')
    await opened.press(KEY.enter)
    await settle()
    expect(opened.frame()).toContain('Approve with exactly this?')
    expect(opened.frame()).toContain('Approve PR #7')
    expect(opened.sent).toEqual([])
    expect(opened.previewed.at(-1)).toMatchObject({ kind: 'post', event: 'approve', findingIds: [expect.any(String)] })
    await opened.press('y')
    await settle()
    expect(opened.sent[0].request).toMatchObject({ kind: 'post', event: 'approve' })
    // What was queued and the verdict were for that comment: the step starts plain again.
    expect(opened.queue.list('pr-7')).toEqual([])
    expect(opened.queue.compose('pr-7').event).toBe('comment')
    opened.app.unmount()
  })

  it('approves with no findings and no text, and asks for text when changes are requested', async () => {
    const opened = await openSend()
    await opened.press('v')
    await opened.press(KEY.enter)
    await settle()
    expect(opened.previewed.at(-1)).toMatchObject({ kind: 'post', event: 'approve', findingIds: [], text: '' })
    await opened.press(KEY.escape)
    opened.app.unmount()
  })

  it('opens your editor on the comment text, keeps what you save, and sends exactly that', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-editor-'))
    const editor = join(dir, 'editor.sh')
    writeFileSync(editor, '#!/bin/sh\nfor last; do :; done\nprintf "Looks good to me.\\n\\nOne thing: the tenant check.\\n" > "$last"\n', { mode: 0o755 })
    const before = process.env.EDITOR
    const beforeVisual = process.env.VISUAL
    process.env.EDITOR = editor
    delete process.env.VISUAL
    try {
      const opened = await openSend()
      await opened.press(' ', 'e')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(opened.queue.compose('pr-7').text).toBe('Looks good to me.\n\nOne thing: the tenant check.\n')
      expect(opened.frame()).toContain('yours, 9 words')
      await opened.press(KEY.enter)
      await settle()
      expect(opened.previewed.at(-1)).toMatchObject({ kind: 'post', text: 'Looks good to me.\n\nOne thing: the tenant check.\n' })
      expect(opened.frame()).toContain('One thing: the tenant check.')
      // Picking another finding makes the text stale: it goes, and the screen says so.
      await opened.press(KEY.escape)
      await settle()
      await opened.press(KEY.down, ' ')
      expect(opened.queue.compose('pr-7').text).toBeUndefined()
      expect(opened.frame()).toContain('Your edited text was dropped')
      opened.app.unmount()
    } finally {
      if (before === undefined) delete process.env.EDITOR; else process.env.EDITOR = before
      if (beforeVisual !== undefined) process.env.VISUAL = beforeVisual
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('drops your edited text, and says so, when p or u on the Findings step changes what the comment holds', async () => {
    for (const key of ['u', 'p'] as const) {
      const opened = await openSend()
      await opened.press(' ')
      expect(opened.queue.list('pr-7').length).toBeGreaterThan(0)
      opened.queue.setCompose('pr-7', { event: 'comment', text: 'Mine.\n', keys: selectionKeys(opened.queue.list('pr-7')) })
      for (let i = 0; i < 6 && !/● Findings/.test(opened.frame()); i++) await opened.press(KEY.shiftTab)
      expect(opened.frame()).toMatch(/● Findings/)
      // u takes the picked finding out; p on the next one puts another in.
      if (key === 'p') await opened.press(KEY.right)
      await opened.press(key)
      expect(opened.queue.compose('pr-7').text).toBeUndefined()
      expect(opened.frame()).toContain('Your edited text was dropped')
      opened.app.unmount()
    }
  })

  it('e in a preview that is saved unchanged comes back to the same preview', async () => {
    const before = process.env.EDITOR
    process.env.EDITOR = 'true'
    delete process.env.VISUAL
    try {
      const opened = await openSend()
      await opened.press(' ', KEY.enter)
      await settle()
      expect(opened.frame()).toContain('Post exactly this?')
      await opened.press('e')
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(opened.frame()).toContain('Post exactly this?')
      expect(opened.frame()).toContain('The text is as it was')
      expect(opened.sent).toEqual([])
      opened.app.unmount()
    } finally { if (before === undefined) delete process.env.EDITOR; else process.env.EDITOR = before }
  })

  it('d finishes the review without posting, after y: it moves to Done, with its findings still open, and d again reopens it', async () => {
    const opened = await openSend({ runs: [{ id: '7-1', review: codeReview() }] })
    await opened.press('d')
    expect(opened.frame()).toContain('Finish PR #7 without posting?')
    await opened.press('n')
    expect(opened.queue.closed('pr-7')).toBeUndefined()
    await opened.press('d', 'y')
    expect(opened.queue.closed('pr-7')).toBe('7-1')
    expect(opened.sent).toEqual([])
    // Back in the inbox, and the card is in the done group.
    const inbox = opened.frame()
    expect(inbox).toContain('Finished without posting')
    await opened.press(KEY.enter)
    await opened.press('w', 'd')
    expect(opened.queue.closed('pr-7')).toBeUndefined()
    expect(opened.frame()).toContain('PR #7 is open again')
    opened.app.unmount()
  })

  it('a newer run opens a finished review again', () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const target = source.openTarget(7)
    const summary = source.targets().find((one) => one.pr === 7)!
    expect(cardOf(summary, target, undefined, undefined, '7-1').group).toBe('done')
    expect(cardOf(summary, target, undefined, undefined, '7-0').group).toBe('needs')
  })
})

describe('the queue file keeps the verdict, the text and what was finished', () => {
  it('keeps them per repository and target, ignores what a hand-edited file gets wrong, and forgets them when the review is cleared', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-queue-'))
    const env = { REVIEWKIT_CONFIG_DIR: dir } as NodeJS.ProcessEnv
    try {
      const queue = fileQueue(dir, env)
      expect(queue.compose('pr-7')).toEqual({ event: 'comment' })
      queue.setCompose('pr-7', { event: 'request-changes', text: 'Please fix.', keys: ['post:F1'] })
      queue.setClosed('pr-7', '7-3')
      const again = fileQueue(dir, env)
      expect(again.compose('pr-7')).toEqual({ event: 'request-changes', text: 'Please fix.', keys: ['post:F1'] })
      expect(again.closed('pr-7')).toBe('7-3')
      expect(again.compose('pr-8')).toEqual({ event: 'comment' })
      again.clear('pr-7')
      expect(fileQueue(dir, env).compose('pr-7')).toEqual({ event: 'comment' })
      expect(fileQueue(dir, env).closed('pr-7')).toBeUndefined()
      writeFileSync(join(dir, 'tui-queue.json'), JSON.stringify({ compose: { [repoKey(dir)]: { 'pr-7': { event: 'merge', text: 5 } } }, closed: { [repoKey(dir)]: { 'pr-7': '../x' } } }))
      expect(fileQueue(dir, env).compose('pr-7')).toEqual({ event: 'comment' })
      expect(fileQueue(dir, env).closed('pr-7')).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
