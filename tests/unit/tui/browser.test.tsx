// The report browser rendered with ink-testing-library: no terminal, keys through stdin,
// frames compared to snapshots at 100×30 and 60×20 with the colours stripped.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import { codeReview, fixtureSource, hostileReview, INJECTED, paneText, qaReview } from './fixtures'

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]
const KEY = { enter: '\r', down: '\u001B[B', up: '\u001B[A', tab: '\t', escape: '\u001B' }

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

function open(review: ReturnType<typeof codeReview>, size: Size) {
  const { source, decisions } = fixtureSource([{ id: '7-1', review }, { id: '7-2', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }])
  const app = render(<App source={source} initial={source.open('7-1')} size={size} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
    }
    return frame()
  }
  return { app, frame, press, decisions }
}

/** Every line of a frame fits the width, and the frame the height. */
function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

afterEach(() => vi.restoreAllMocks())

describe.each(SIZES)('report browser at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('shows a code review: verdict, findings, an expanded finding, the reading guide, the help and a filter', async () => {
    const { app, frame, press } = open(codeReview(), size)
    await settle()
    const frames: Record<string, string> = { list: frame() }
    frames.expanded = await press('j', KEY.enter)
    frames.movedWhileExpanded = await press(KEY.down)
    frames.guide = await press('2')
    frames.guideExpanded = await press(KEY.enter)
    frames.help = await press('?')
    await press(KEY.escape)
    frames.filtered = await press('1', '/', 't', 'e', 'n', 'a', 'n', 't', KEY.enter)
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} ${label}`)
    }
    expect(frames.list.indexOf('Request changes')).toBeLessThan(frames.list.indexOf('Blockers'))
    expect(frames.list.indexOf('Blockers')).toBeLessThan(frames.list.indexOf('Should fix'))
    expect(frames.list.indexOf('Should fix')).toBeLessThan(frames.list.indexOf('Also noted'))
    // In the pane under the list (lower case), or expanded in place.
    expect(frames.expanded).toMatch(/fix/i)
    expect(frames.filtered).toContain('Tenant check')
    expect(frames.filtered).not.toContain('Timeout error')
    app.unmount()
  })

  it('shows a QA run: the hand-off, an expanded case and a manual check', async () => {
    const { app, frame, press } = open(qaReview(), size)
    await settle()
    const frames: Record<string, string> = { handoff: frame() }
    frames.caseExpanded = await press(KEY.enter)
    // With a details pane, enter moved into it: esc comes back to the list first.
    frames.checkExpanded = await press(...(size.rows >= 24 ? [KEY.escape] : []), 'G', 'k')
    frames.guide = await press(']')
    for (const [label, text] of Object.entries(frames)) {
      fits(text, size)
      expect(text).toMatchSnapshot(`${name} qa ${label}`)
    }
    expect(frames.handoff).toContain('QA, not a code review')
    expect(frames.handoff).toContain('Two timeouts report failure')
    expect(paneText(frames.checkExpanded)).toContain('Two tasks appeared after reconnecting')
    app.unmount()
  })
})

describe('report browser actions', () => {
  const size = SIZES[0]

  it('files a finding with f, as finding file does', async () => {
    const { app, press, decisions } = open(codeReview(), size)
    await settle()
    expect(await press('f')).toContain('Where you filed it')
    const after = await press('h', 't', 't', 'p', 's', ':', '/', '/', 'x', KEY.enter)
    expect(decisions).toEqual([{ id: '7-1', findingIds: ['22222222-1111-4111-8111-222222222222'], decision: 'file', reason: 'https://x', kind: undefined }])
    expect(after).toContain('[filed]')
    expect(after).toContain('run 7-1: 1 finding filed')
    app.unmount()
  })

  it('dismisses a finding with d, a kind and a reason, and Esc cancels', async () => {
    const { app, press, decisions } = open(codeReview(), size)
    await settle()
    expect(await press('j', 'd')).toContain('Dismiss as: c contradicted · d decided · n not-worth-it')
    await press(KEY.escape)
    expect(decisions).toEqual([])
    await press('d', 'n')
    const after = await press('d', 'u', 'p', KEY.enter)
    expect(decisions).toEqual([{ id: '7-1', findingIds: ['11111111-1111-4111-8111-111111111111'], decision: 'dismiss', reason: 'dup', kind: 'not-worth-it' }])
    expect(after).toContain('[dismissed: not-worth-it]')
    app.unmount()
  })

  it('shows a refusal instead of recording it', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    vi.spyOn(source, 'decide').mockRejectedValue(new Error('--kind contradicted needs a --reason that cites the code'))
    const app = render(<App source={source} initial={source.open('7-1')} size={size} />)
    await settle()
    for (const key of ['d', 'c', KEY.enter]) { app.stdin.write(key); await settle() }
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('refused: --kind contradicted needs a --reason')
    app.unmount()
  })

  it('offers no file or dismiss on a QA run, and says why the editor has nothing to open', async () => {
    const { app, press, decisions } = open(qaReview(), size)
    await settle()
    await press('f', 'd')
    expect(decisions).toEqual([])
    expect(await press('e')).toContain('Nothing to open here')
    app.unmount()
  })

  it('picks another run with r, and opens the picker when there is no run', async () => {
    const { app, press } = open(codeReview(), size)
    await settle()
    const picker = await press('r')
    expect(picker).toContain('reviewkit  history')
    expect(picker).toMatchSnapshot('picker')
    const qa = await press('j', KEY.enter)
    expect(qa).toContain('Hand-off')
    app.unmount()

    const empty = fixtureSource([])
    const none = render(<App source={empty.source} size={size} />)
    await settle()
    expect(stripVTControlCharacters(none.lastFrame() ?? '')).toContain('No reviews in this repository yet')
    none.unmount()
  })
})

describe('copying findings', () => {
  it('copies the selected finding with c and every finding with C, as Markdown, and says how', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={source} initial={source.open('7-1')} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return copied.length === 1 ? { program: 'wl-copy' } : { file: `/tmp/${name}` } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    await settle()
    app.stdin.write('c')
    await settle()
    expect(frame()).toContain('copied Tenant check is skipped on the retry path as Markdown')
    expect(copied[0].text).toMatch(/^- \*\*Tenant check is skipped on the retry path\*\* \(Blocker, risk H\) `src\/api\/tasks.ts:41`/)
    expect(copied[0].text).toContain('  - Fix: Call assertTenant()')
    app.stdin.write('C')
    await settle()
    expect(frame()).toContain('copied 5 findings via OSC 52 · also in /tmp/reviewkit-7-1-findings.md')
    const all = copied[1].text
    expect(all).toMatch(/^## Review: PR #7/)
    expect(all.indexOf('### Blockers')).toBeLessThan(all.indexOf('### Should fix'))
    expect(all.indexOf('### Should fix')).toBeLessThan(all.indexOf('### Also noted'))
    expect(all.match(/^- \*\*/gm)).toHaveLength(5)
    app.unmount()
  })
})

describe('copying the other tabs', () => {
  it('copies the selected row with c and the whole tab with C on the reading guide and the hand-off, and the palette runs the same', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }, { id: '7-2', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }])
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={source} initial={source.open('7-1')} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    // The status bar shows the arrows, and c to copy; j/k and h/l still work.
    expect(frame()).toContain('↑/↓ move · ←/→ tabs')
    expect(frame()).not.toContain('j/k')
    expect(frame()).toContain('c copy')
    await press('l')
    expect(await press('c')).toMatch(/copied \S+:\d+ as Markdown/)
    expect(copied[0].text).toMatch(/^- \*\*\S+:\d+\*\*\n  - Evidence: /)
    expect(copied[0].name).toBe('reviewkit-7-1-reading-guide-row.md')
    expect(await press('C')).toContain('copied the reading guide as Markdown')
    expect(copied[1].text).toMatch(/^## Reading guide: PR #7/)
    expect(copied[1].text).toContain('### Read closely')
    // The palette's copy runs the same code as C.
    await press('\u0010', ...'copy the reading'.split(''), KEY.enter)
    expect(copied[2].text).toBe(copied[1].text)
    app.unmount()

    const qa = render(<App source={source} initial={source.open('7-2')} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
    await settle()
    qa.stdin.write('c')
    await settle()
    expect(copied[3].text).toMatch(/^- \*\*.+\*\*\n  - Scenario: /)
    qa.stdin.write('C')
    await settle()
    expect(copied[4].text).toMatch(/^## Hand-off: PR #7/)
    expect(copied[4].text).toContain('### Check by hand')
    qa.unmount()
  })
})

describe('the command palette', () => {
  it('opens with ctrl-p or :, filters as you type, runs the command and closes with esc', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const copied: string[] = []
    const app = render(<App source={source} initial={source.open('7-1')} size={SIZES[0]} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    const open = await press('\u0010')
    expect(open).toContain('Commands')
    expect(open).toContain('Copy all findings as Markdown')
    // A command that can't run here says why.
    expect(open).toMatch(/Start a new review\s+\(no review can start here\)/)
    expect(open).not.toContain('Go to new review')
    const filtered = await press('c', 'o', 'p', 'y', ' ', 'a', 'l', 'l')
    expect(filtered).toContain('Copy all findings as Markdown')
    expect(filtered).not.toContain('File this finding')
    const ran = await press(KEY.enter)
    expect(copied).toHaveLength(1)
    expect(ran).not.toContain('type to filter')
    expect(ran).toContain('copied 5 findings as Markdown')
    expect(await press(':')).toContain('type to filter')
    expect(await press(KEY.escape)).not.toContain('type to filter')
    app.unmount()
  })
})

describe('a terminal too small', () => {
  it('says so below 40×10, and draws the browser once there is room', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const initial = source.open('7-1')
    const app = render(<App source={source} initial={initial} size={{ columns: 30, rows: 8 }} />)
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('Terminal too small for the review browser: 40×10 at least')
    app.rerender(<App source={source} initial={initial} size={{ columns: 40, rows: 10 }} />)
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('Blockers')
    app.unmount()
  })
})

describe('the editor key', () => {
  it('refuses a path outside the repository, and says so', async () => {
    const review = codeReview()
    Object.assign(review.findings[0], { path: '../../../../etc/passwd' })
    const { source } = fixtureSource([{ id: '7-1', review }])
    const app = render(<App source={source} initial={source.open('7-1')} size={SIZES[0]} />)
    await settle()
    app.stdin.write('e')
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('../../../../etc/passwd is outside this repository; not opening it.')
    app.unmount()
  })
})

describe('review text in the terminal', () => {
  it('draws escape sequences in review text as nothing: no links, clipboard, colour, hidden text or clears', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: hostileReview() }])
    vi.spyOn(source, 'decide').mockRejectedValue(new Error('refused \u001B]52;c;ZXZpbA==\u0007 here'))
    const app = render(<App source={source} initial={source.open('7-1')} size={SIZES[0]} />)
    await settle()
    const frames: string[] = [app.lastFrame() ?? '']
    for (const key of [KEY.enter, 'd', 'n', KEY.enter, '2', KEY.enter]) {
      app.stdin.write(key)
      await settle()
      frames.push(app.lastFrame() ?? '')
    }
    for (const frame of frames) expect(frame).not.toMatch(INJECTED)
    const all = frames.map((frame) => stripVTControlCharacters(frame)).join('\n')
    // The text around the escapes still shows.
    for (const text of ['Tenant', 'click here', 'red', 'hidden', 'zerowidthbidiisobommark', 'Fix', 'Guide', 'refused  here']) expect(all).toContain(text)
    app.unmount()
  })
})
