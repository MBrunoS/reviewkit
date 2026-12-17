// The report browser rendered with ink-testing-library: no terminal, keys through stdin,
// frames compared to snapshots at 100×30 and 60×20 with the colours stripped.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import stringWidth from 'string-width'
import { App, type Size } from '../../../scripts/tui/app'
import { hardWrap } from '../../../scripts/tui/screens/ReportBrowser'
import { codeReview, fixtureSource, flat, hostileReview, INJECTED, paneText, qaReview, type FixtureRun } from './fixtures'

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]
const KEY = { enter: '\r', down: '\u001B[B', up: '\u001B[A', tab: '\t', escape: '\u001B' }

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
/** Mark as filed elsewhere has no key of its own: ctrl-p, its name, enter. */
const MARK_FILED = ['\u0010', ...'mark as'.split(''), KEY.enter]

function open(review: ReturnType<typeof codeReview>, size: Size, { summary = false } = {}) {
  const { source, decisions, checked, previewed, sent } = fixtureSource([{ id: '7-1', review }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], { summary })
  const app = render(<App source={source} initial={{ pr: 7 }} size={size} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
    }
    return frame()
  }
  return { app, frame, press, decisions, checked, previewed, sent }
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

  it('marks a finding filed elsewhere from the palette, as finding file does', async () => {
    const { app, press, decisions } = open(codeReview(), size)
    await settle()
    expect(await press(...MARK_FILED)).toContain('Where you filed it')
    const after = await press('h', 't', 't', 'p', 's', ':', '/', '/', 'x', KEY.enter)
    expect(decisions).toEqual([{ id: '7-1', findingIds: ['22222222-1111-4111-8111-222222222222'], decision: 'file', reason: 'https://x', kind: undefined }])
    expect(after).toContain('[filed]')
    expect(after).toContain('run 7-1: 1 finding filed')
    app.unmount()
  })

  it('dismisses a finding with d, a kind and a reason, and Esc cancels', async () => {
    const { app, press, decisions } = open(codeReview(), size)
    await settle()
    // A dialog under the list: the finding, then the choices and what each means.
    const asked = await press('j', 'd')
    expect(asked).toContain('╭─ Dismiss this finding ─')
    expect(asked).toMatch(/│ A retry can save twice\s+│/)
    expect(asked).toMatch(/c {2}contradicted {2}the code already handles it/)
    expect(asked).toMatch(/n {2}not-worth-it {2}real, but not worth acting on/)
    await press(KEY.escape)
    expect(decisions).toEqual([])
    await press('d', 'n')
    const typing = await press('d', 'u', 'p')
    expect(typing).toContain('╭─ Dismiss this finding as not-worth-it ─')
    expect(typing).toContain('Why (optional)')
    expect(typing).toMatch(/│ › dup \s+│/)
    expect(typing).toContain('enter save · esc cancel')
    const after = await press(KEY.enter)
    expect(decisions).toEqual([{ id: '7-1', findingIds: ['11111111-1111-4111-8111-111111111111'], decision: 'dismiss', reason: 'dup', kind: 'not-worth-it' }])
    expect(after).toContain('[dismissed: not-worth-it]')
    app.unmount()
  })

  it('reopens a decided finding with U after asking, keeps it on any other key, and refuses one with no decision (#158)', async () => {
    const { app, press, decisions } = open(codeReview(), size)
    await settle()
    expect(await press('U')).toContain("can't reopen here: no decision on it to undo")
    await press('d', 'n', KEY.enter)
    expect(await press('U')).toContain('Reopen it? Undoes your decision in run 7-1 · y reopen · any key keeps it')
    expect(await press('n')).toContain('kept the decision')
    expect(decisions.map(({ decision }) => decision)).toEqual(['dismiss'])
    await press('U')
    const after = await press('y')
    expect(decisions.at(-1)).toEqual({ id: '7-1', findingIds: ['22222222-1111-4111-8111-222222222222'], decision: 'reopen', reason: undefined, kind: undefined })
    expect(after).toContain('run 7-1: 1 finding reopened')
    expect(after).not.toContain('[dismissed')
    app.unmount()
  })

  it('posts a finding or the review only after showing exactly what it sends, and y sends that (#158)', async () => {
    const { app, press, previewed, sent } = open(codeReview(), size)
    await settle()
    const shown = await press('p')
    expect(previewed).toEqual([{ kind: 'post', run: '7-1', findingIds: ['22222222-1111-4111-8111-222222222222'] }])
    expect(shown).toContain('Post on PR #7 in example/tasks')
    expect(shown).toContain('----- begin tok-1 -----')
    expect(shown).toContain('- 22222222-1111-4111-8111-222222222222')
    expect(shown).toContain('Post exactly this? y post')
    fits(shown, size)
    expect(shown).toMatchSnapshot('100x30 post preview')
    // esc sends nothing.
    expect(await press(KEY.escape)).toContain('nothing sent')
    expect(sent).toEqual([])
    // P: the whole review, from any tab; y sends it with the token of the text on screen.
    await press('2', 'P')
    expect(previewed.at(-1)).toEqual({ kind: 'post', run: '7-1', findingIds: [] })
    const after = await press('y')
    expect(sent).toEqual([{ request: { kind: 'post', run: '7-1', findingIds: [] }, token: 'tok-2' }])
    expect(after).toContain('posted on PR #7')
    // f: only on a finding that links a draft; one you filed yourself is marked from the palette.
    expect(await press('1', 'f')).toContain("can't file an issue here: it has no issue draft · filed it yourself? ctrl-p")
    app.unmount()
  })

  it('files the issue draft a finding links to, after showing it (#158)', async () => {
    const review = codeReview()
    review.findings[0].draft = 'Draft: `issues/tenant.md`'
    const { app, press, previewed, sent } = open(review, size)
    await settle()
    const shown = await press('f')
    expect(previewed).toEqual([{ kind: 'issue', run: '7-1', draft: 'tenant.md' }])
    expect(shown).toContain('File an issue in example/tasks')
    expect(shown).toContain('Title: Issue from tenant.md')
    expect(shown).toContain('No label')
    expect(shown).toContain('File exactly this? y file')
    await press('y')
    expect(sent).toEqual([{ request: { kind: 'issue', run: '7-1', draft: 'tenant.md' }, token: 'tok-1' }])
    app.unmount()
  })

  it('records a manual check\'s result with m, a status and a note, on the newest finished run (#158)', async () => {
    const { app, press, checked } = open(qaReview(), size)
    await settle()
    expect(await press('m')).toContain("can't record a result here: select a manual check")
    const asked = await press('G', 'm')
    expect(asked).toContain("╭─ Record M2's result ─")
    expect(asked).toMatch(/p {2}pass {10}it behaves as the check says/)
    expect(asked).toContain('s  skip')
    await press(KEY.escape)
    expect(checked).toEqual([])
    expect(await press('m', 's')).toMatch(/╭─ M2: skip ─[\s\S]*Why you skipped it \(optional\)/)
    const after = await press('n', 'o', ' ', 'a', 'p', 'p', KEY.enter)
    expect(checked).toEqual([{ id: '7-1', checkId: 'M2', status: 'skip', note: 'no app' }])
    expect(after).toContain('run 7-1: M2 recorded as skip (no app)')
    // A fail needs what you saw: the source refuses it, and the screen says so.
    await press('m', 'f')
    expect(await press(KEY.enter)).toContain('refused: a fail needs --note')
    app.unmount()
  })

  it('says what the finished review still asks of you, on its tabs and on Home, without keeping it open (#158)', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview(), tasks: '1 manual check (M1) · post requested' }])
    const app = render(<App source={source} initial={{ pr: 7 }} size={size} />)
    await settle()
    const frame = stripVTControlCharacters(app.lastFrame() ?? '').replace(/\s+/g, ' ')
    expect(frame).toContain('! waiting for you: 1 manual check (M1) · post requested')
    app.unmount()
    const home = render(<App source={source} home size={size} />)
    await settle()
    // The verdict stays first on Home, the tasks after it (#158).
    expect(stripVTControlCharacters(home.lastFrame() ?? '').replace(/\s+/g, ' ')).toMatch(/Open latest report \S+ request changes · ! for you: 1 manual/)
    home.unmount()
  })

  it('shows a refusal instead of recording it', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    vi.spyOn(source, 'decide').mockRejectedValue(new Error('--kind contradicted needs a --reason that cites the code'))
    const app = render(<App source={source} initial={{ pr: 7 }} size={size} />)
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
    // History lists reviews by target, the last active first: PR 8's QA review is the first row.
    const qa = await press('k', KEY.enter)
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
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return copied.length === 1 ? { program: 'wl-copy' } : { file: `/tmp/${name}` } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    await settle()
    app.stdin.write('c')
    await settle()
    expect(frame()).toContain('copied Tenant check is skipped on the retry path as Markdown')
    // What, Why, Where, Fix, then the whole evidence: no run, no history.
    expect(copied[0].text).toBe([
      'Blocker · high risk',
      '',
      '**Tenant check is skipped on the retry path**',
      '- **What:** Save again after a timeout.',
      '- **Why:** The reviewer must verify deduplication.',
      '- **Where:** `src/api/tasks.ts:41`',
      '- **Fix:** Call assertTenant() before the retry branch, and add a test with two tenants.',
      '- **Evidence:** Reproduced: tenant B read tenant A task after a forced timeout (pnpm vitest run tests/tenant.test.ts). (proof)',
    ].join('\n'))
    app.stdin.write('C')
    await settle()
    expect(frame()).toContain('copied 5 findings via OSC 52 · also in /tmp/reviewkit-pr-7-findings.md')
    const all = copied[1].text
    expect(all).toMatch(/^## Review: PR #7/)
    expect(all.indexOf('### Blockers')).toBeLessThan(all.indexOf('### Should fix'))
    expect(all.indexOf('### Should fix')).toBeLessThan(all.indexOf('### Also noted'))
    expect(all.match(/^- \*\*What:\*\*/gm)).toHaveLength(5)
    // Findings are paragraphs apart.
    expect(all).toContain('(proof)\n\n### Should fix\n\nShould fix · high risk\n\n**A retry can save twice**')
    expect(all).not.toMatch(/Raised|run 1/)
    app.unmount()
  })
})

describe('handing the review to your agent (#158)', () => {
  it('copies the prompt with a, offers it with the report in the palette, and says what to do with it', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const asked: { id: string; withReport?: boolean }[] = []
    const withPrompt = { ...source, agentPrompt: (id: string, withReport?: boolean) => { asked.push({ id, withReport }); return `ReviewKit run ${id}: PR #7\nUse the ReviewKit skill.${withReport ? '\n\nthe report' : ''}` } }
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={withPrompt} initial={{ pr: 7 }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return copied.length === 1 ? { program: 'wl-copy' } : { file: `/tmp/${name}` } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    await settle()
    app.stdin.write('a')
    await settle()
    expect(frame()).toContain('Copied. Paste it into Claude or Codex.')
    expect(copied[0]).toEqual({ text: 'ReviewKit run 7-1: PR #7\nUse the ReviewKit skill.', name: 'reviewkit-7-1-prompt.txt' })
    for (const key of [':', ...'with the report', KEY.enter]) { app.stdin.write(key); await settle() }
    expect(asked.at(-1)).toEqual({ id: '7-1', withReport: true })
    expect(copied[1].text).toContain('the report')
    expect(copied[1].name).toBe('reviewkit-7-1-prompt-with-report.txt')
    expect(frame()).toContain('Copied via OSC 52. Paste it into Claude or Codex')
    app.unmount()
  })

  it('says why it can\'t: nothing to point at, or no agent on PATH for A', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const bare = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    await settle()
    bare.stdin.write('a')
    await settle()
    expect(stripVTControlCharacters(bare.lastFrame() ?? '')).toContain("can't hand it to your agent: there is no installation to point an agent at")
    bare.unmount()
    const path = process.env.PATH
    process.env.PATH = '/nonexistent-reviewkit-path'
    try {
      const app = render(<App source={{ ...source, agentPrompt: () => 'prompt' }} initial={{ pr: 7 }} size={SIZES[0]} />)
      await settle()
      app.stdin.write('A')
      await settle()
      expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('neither claude nor codex is on PATH: a copies the prompt to paste')
      app.unmount()
    } finally { process.env.PATH = path }
  })
})

describe('copying the other tabs', () => {
  it('copies the selected row with c and the whole tab with C on the reading guide and the hand-off, and the palette runs the same', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }])
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    // The status bar shows what you do with a finding: dismiss, copy, file its issue, post.
    expect(frame()).toContain('d dismiss · c copy · f file issue · p post · ? help · q quit')
    expect(frame()).not.toContain('j/k')
    expect(frame()).toContain('c copy')
    await press('l')
    expect(await press('c')).toMatch(/copied \S+:\d+ as Markdown/)
    expect(copied[0].text).toMatch(/^- \*\*\S+:\d+\*\*\n  - Evidence: /)
    expect(copied[0].name).toBe('reviewkit-pr-7-reading-guide-row.md')
    expect(await press('C')).toContain('copied the reading guide as Markdown')
    expect(copied[1].text).toMatch(/^## Reading guide: PR #7/)
    expect(copied[1].text).toContain('### Read closely')
    // The palette's copy runs the same code as C.
    await press('\u0010', ...'copy the reading'.split(''), KEY.enter)
    expect(copied[2].text).toBe(copied[1].text)
    app.unmount()

    const qa = render(<App source={source} initial={{ pr: 8 }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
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
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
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
    const initial = { pr: 7 }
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
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    await settle()
    app.stdin.write('e')
    await settle()
    expect(stripVTControlCharacters(app.lastFrame() ?? '')).toContain('../../../../etc/passwd is outside this repository; not opening it.')
    app.unmount()
  })
})

describe('review text in the terminal', () => {
  it('draws escape sequences in review text as nothing: no links, clipboard, colour, hidden text or clears', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: hostileReview() }], { summary: true })
    vi.spyOn(source, 'decide').mockRejectedValue(new Error('refused \u001B]52;c;ZXZpbA==\u0007 here'))
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    await settle()
    const frames: string[] = [app.lastFrame() ?? '']
    // Summary first (its change selected, so its place and explanation are drawn), then Findings (dismiss), then the reading guide.
    for (const key of ['j', 'j', '2', KEY.enter, 'd', 'n', KEY.enter, '3', KEY.enter]) {
      app.stdin.write(key)
      await settle()
      frames.push(app.lastFrame() ?? '')
    }
    for (const frame of frames) expect(frame).not.toMatch(INJECTED)
    const all = frames.map((frame) => stripVTControlCharacters(frame)).join('\n')
    // The text around the escapes still shows.
    for (const text of ['Tenant', 'click here', 'red', 'hidden', 'zerowidthbidiisobommark', 'Fix', 'Guide', 'Summary', 'Change', 'Because', 'refused  here']) expect(all).toContain(text)
    app.unmount()
  })
})

/** PR 7 reviewed twice: run 2 (head bbbb…) no longer has the timeout finding, so it resolved it. */
function twoRuns(extra: FixtureRun[] = [], options?: Parameters<typeof fixtureSource>[1]) {
  const again = codeReview()
  again.findings = again.findings.filter((f) => f.findingId !== TIMEOUT)
  again.subject.head = 'b'.repeat(40)
  return fixtureSource([{ id: '7-1', review: codeReview() }, { id: '7-2', review: again, finishedAt: '2026-11-21T10:00:00.000Z' }, ...extra], options)
}
const TIMEOUT = '33333333-1111-4111-8111-333333333333'
const BLOCKER = '22222222-1111-4111-8111-222222222222'

function drive(app: ReturnType<typeof render>) {
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
  return { frame, press }
}

describe('one review per target', () => {
  it('merges the findings of its runs: each once with the run that raised it, the resolved ones at the end with the run that resolved them', async () => {
    const { source } = twoRuns()
    const copied: string[] = []
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const { frame, press } = drive(app)
    await settle()
    const list = frame()
    expect(list).toContain('review  ›  PR #7 · 2 runs')
    // Four open findings on the tab; the fifth is resolved, in its own section at the end.
    expect(list).toMatch(/Findings 4 {3}Reading guide 8 {3}Runs 2 {3}Stages/)
    expect(list).toMatch(/Tenant check is skipped on the retry path\s+run 1 · aaaaaaa/)
    expect(list.indexOf('Also noted')).toBeLessThan(list.indexOf('Resolved 1'))
    expect(list).toMatch(/Timeout error is swallowed\s+resolved in run 2 · bbbbbbb/)
    // Its details say where it came from, and what resolved it.
    await press('G')
    expect(paneText(frame())).toContain('Resolved resolved in run 2 · bbbbbbb')
    expect(paneText(frame())).not.toContain('Found in')
    // One an earlier run raised and a later one still has says so, muted.
    expect(paneText(await press('g'))).toContain('Found in run 1, still there in run 2')
    // C copies the merged view, the resolved one marked, and never which run raised what.
    await press('C')
    expect(copied[0]).toMatch(/^## Review: PR #7/)
    expect(copied[0].match(/^- \*\*What:\*\*/gm)).toHaveLength(5)
    expect(copied[0]).toContain('### Resolved\n\nShould fix · medium risk\n\n~~**Timeout error is swallowed**~~ (resolved)\n- **What:**')
    expect(copied[0]).toContain('- **Resolved:** resolved in run 2 · bbbbbbb')
    expect(copied[0]).not.toMatch(/Raised|Found in|still there/)
    app.unmount()
  })

  it('records file and dismiss on the run where the finding is decided, and says why where there is none', async () => {
    const { source, decisions } = twoRuns([], { undecidable: [TIMEOUT] })
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    // The blocker was last raised by run 2: the decision is recorded there.
    const filed = await press(...MARK_FILED, 'x', KEY.enter)
    expect(decisions).toEqual([{ id: '7-2', findingIds: [BLOCKER], decision: 'file', reason: 'x', kind: undefined }])
    expect(filed).toContain('run 7-2: 1 finding filed')
    expect(filed).toContain('[filed]')
    // The resolved finding has nowhere to record a decision here.
    expect(await press('G', 'd')).toContain("can't dismiss here: no finished run still has it to record it on")
    expect(decisions).toHaveLength(1)
    expect(await press('\u0010', ...'mark as'.split(''))).toMatch(/Mark as filed elsewhere\s+\(no finished/)
    app.unmount()
  })

  it('lists its runs on Runs, newest first, and enter shows the selected run\'s stages', async () => {
    const { source } = twoRuns()
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { frame, press } = drive(app)
    await settle()
    const runs = await press('3')
    expect(runs).toMatch(/run 2\s+standard\s+finished\s+bbbbbbb\s+4 findings\s+Nov 21 10:00\s+· stages/)
    expect(runs).toMatch(/run 1\s+standard\s+finished\s+aaaaaaa\s+5 findings/)
    expect(runs.indexOf('run 2')).toBeLessThan(runs.indexOf('run 1 '))
    expect(paneText(runs)).toContain('Reviewed the whole change')
    // enter on run 1: Stages, of run 1.
    await press('j', KEY.enter)
    expect(frame()).toContain('Stages run 1')
    // Back on Runs, run 1 is the one whose stages are open.
    expect(await press('3')).toMatch(/run 1\s+standard\s+finished\s+aaaaaaa\s+5 findings\s+Nov 20 10:00\s+· stages/)
    app.unmount()
  })

  it('opens with a run selected (`reviewkit ui 7-1`): on Runs for a finished one', async () => {
    const { source } = twoRuns()
    const app = render(<App source={source} initial={{ pr: 7, run: '7-1' }} size={SIZES[0]} />)
    const { frame } = drive(app)
    await settle()
    expect(frame()).toMatch(/›\s+run 1\s+standard\s+finished[\s\S]*· stages/)
    app.unmount()
  })
})

describe('run commands on a review', () => {
  const going: FixtureRun = { id: '7-3', review: codeReview(), state: 'active', head: 'c'.repeat(40), createdAt: '2026-11-22T08:15:00.000Z' }

  it('cancels the run still going after asking, and leaves it when the answer is no', async () => {
    const { source, acted } = twoRuns([going])
    const app = render(<App source={source} initial={{ pr: 7, run: '7-1' }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    // On Findings, x acts on the run still going.
    await press('1')
    expect(await press('x')).toContain('Cancel run 7-3? Its work is kept. y yes · any other key no')
    expect(await press('n')).toContain('run 7-3 left as it is')
    expect(acted).toEqual([])
    expect(await press('x', 'y')).toContain('run 7-3: cancelled')
    expect(acted).toEqual([{ id: '7-3', command: 'cancel' }])
    // A finished run can't be cancelled: on Runs, the selected one says why.
    expect(await press('3', 'G', 'x')).toContain("can't cancel: run 7-1 is finished")
    expect(acted).toHaveLength(1)
    app.unmount()
  })

  it('offers finish only when run finish would take it, with the reason otherwise, and asks first', async () => {
    const refused = twoRuns([going], { refusals: { '7-3': 'run 7-3 has no finished report yet; resume it in your agent, or cancel it' } })
    const app = render(<App source={refused.source} initial={{ pr: 7, run: '7-1' }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    expect(await press('1', 'F')).toContain("can't finish: run 7-3 has no finished report yet")
    expect(await press('\u0010', ...'finish'.split(''))).toMatch(/Finish run 7-3\s+\(run 7-3 has no/)
    await press(KEY.escape)
    expect(refused.acted).toEqual([])
    app.unmount()

    const ready = twoRuns([going])
    const again = render(<App source={ready.source} initial={{ pr: 7, run: '7-1' }} size={SIZES[0]} />)
    const view = drive(again)
    await settle()
    expect(await view.press('1', 'F')).toContain('Finish run 7-3?')
    expect(await view.press('y')).toContain('run 7-3: finished')
    expect(ready.acted).toEqual([{ id: '7-3', command: 'finish' }])
    again.unmount()
  })

  it('has no resume key: nothing hands a run back to an agent (#158)', async () => {
    const { source, acted } = twoRuns([going])
    const copied: string[] = []
    const app = render(<App source={source} initial={{ pr: 7, run: '7-1' }} size={{ columns: 160, rows: 30 }} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const { press } = drive(app)
    await settle()
    const shown = await press('1', 'R')
    expect(shown).not.toContain('resume run')
    expect(copied).toEqual([])
    expect(acted).toEqual([])
    app.unmount()
  })

  it('offers the same from history, for the selected review\'s run still going', async () => {
    const { source, acted } = twoRuns([going])
    const app = render(<App source={source} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    expect(await press('x')).toContain('Cancel run 7-3?')
    expect(await press('y')).toContain('run 7-3: cancelled')
    expect(acted).toEqual([{ id: '7-3', command: 'cancel' }])
    app.unmount()
  })
})

describe('H: prepare to test (the app for a delivered review)', () => {
  const ENVIRONMENT = '## Prepared environment\nApp: http://localhost:4100, login ana@example.test\nM1: http://localhost:4100/tasks/3'
  const qa = (over: Partial<FixtureRun> = {}) => fixtureSource([{ id: '7-1', review: qaReview(), ...over }])

  it('asks first, then starts the preparation in a panel that says it goes on if you close it', async () => {
    const { source, handoffs } = qa()
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    expect(await press('H')).toContain('Prepare run 7-1 to test by hand? It stays up until H stops it. y yes')
    expect(await press('n')).toContain('run 7-1 left as it is')
    expect(handoffs).toEqual([])
    await press('H')
    const started = await press('y')
    expect(started).toContain('Hand-off · run 7-1')
    expect(started).toContain('Starting the preparation of run 7-1')
    expect(started).toContain('esc close: it goes on')
    expect(handoffs).toEqual([{ id: '7-1' }])
    app.unmount()
  })

  it('follows the preparation in the panel: preparing with its output, then ready with how to reach it', async () => {
    const run: FixtureRun = { id: '7-1', review: qaReview() }
    const { source } = fixtureSource([run])
    const copied: string[] = []
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 120, rows: 40 }} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const { frame, press } = drive(app)
    await settle()
    await press('H', 'y')
    const startedAt = new Date().toISOString()
    run.handoffStatus = { state: 'preparing', startedAt, log: ['installing dependencies', 'starting the app on port 4100'] }
    // Any key the panel takes draws it again; the panel also reads it each second.
    const preparing = await press('k')
    expect(preparing).toContain('Preparing the app')
    expect(preparing).toContain('starting the app on port 4100')
    expect(preparing).toContain('HAND-OFF')
    run.handoff = 'ready'
    run.handoffStatus = { state: 'ready', startedAt, endedAt: new Date(Date.parse(startedAt) + 125_000).toISOString(), environment: ENVIRONMENT, log: [] }
    const ready = await press('k')
    expect(ready).toContain('The app is ready · prepared in 2m 05s')
    expect(ready).toContain('App: http://localhost:4100, login ana@example.test')
    expect(ready).not.toContain('## Prepared environment')
    expect(ready).toContain('H stop the app')
    await press('c')
    expect(copied).toEqual([`${ENVIRONMENT}\n`])
    // esc closes it; H opens it again on the app that is up.
    expect(await press(KEY.escape)).not.toContain('Hand-off · run 7-1')
    expect(await press('H')).toContain('The app is ready')
    expect(frame()).toContain('Hand-off · run 7-1')
    app.unmount()
  })

  it('stops the app from the panel, after asking', async () => {
    const up = qa({ handoff: 'ready', environment: ENVIRONMENT })
    const app = render(<App source={up.source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    expect(await press('H')).toContain('The app is ready')
    expect(await press('H')).toContain('Stop the app of run 7-1? y yes')
    await press('y')
    expect(up.handoffs).toEqual([{ id: '7-1', options: { stop: true } }])
    app.unmount()
  })

  it('says why a preparation failed, with its last output, and H tries again', async () => {
    const { source, handoffs } = qa({ handoffStatus: { state: 'failed', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:03:00.000Z', reason: 'the session ended without writing a Prepared environment section to checklist.md', log: ['Error: port 4100 is in use'] } })
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 120, rows: 40 }} />)
    const { press } = drive(app)
    await settle()
    const failed = await press('H')
    expect(failed).toContain('The app was not prepared')
    expect(failed).toContain('without writing a Prepared environment section')
    expect(failed).toContain('Error: port 4100 is in use')
    expect(failed).toContain('H try again')
    expect(await press('H')).toContain('Prepare run 7-1 to test by hand?')
    await press('y')
    expect(handoffs).toEqual([{ id: '7-1' }])
    app.unmount()
  })

  it('shows a start the launcher refused as a failure, in its own words', async () => {
    const { source } = qa()
    source.handoff = async () => { throw new Error('the app was not prepared: ReviewKit runs no PR code in CI') }
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 120, rows: 40 }} />)
    const { press } = drive(app)
    await settle()
    await press('H', 'y')
    const failed = await press('k')
    expect(failed).toContain('The app was not prepared')
    expect(failed).toContain('ReviewKit runs no PR code in CI')
    app.unmount()
  })

  it('asks before PR code runs here for the first time, and goes on only with a y', async () => {
    const { source, handoffs } = qa()
    const questions: unknown[][] = []
    source.prCodeQuestion = (...args) => { questions.push(args); return 'Allow PR code for this repository?' }
    source.allowPrCode = vi.fn()
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    await press('H')
    expect(await press('y')).toContain('y allow · other key no')
    expect(questions).toEqual([['7-1', true]])
    // There is no preparing it without PR code: n is no answer.
    expect(await press('n')).toContain('run 7-1 left as it is')
    expect(handoffs).toEqual([])
    await press('H', 'y', 'y')
    expect(source.allowPrCode).toHaveBeenCalledTimes(1)
    expect(handoffs).toEqual([{ id: '7-1' }])
    app.unmount()
  })

  it('shows a preparation still going, and starts nothing', async () => {
    const busy = qa({ handoff: 'preparing' })
    const second = render(<App source={busy.source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const again = drive(second)
    await settle()
    // H on a preparation still going shows it; H there says it is still going, and starts nothing.
    expect(await again.press('H')).toContain('Preparing the app')
    expect(await again.press('H')).toContain('the app for run 7-1 is still being prepared')
    expect(busy.handoffs).toEqual([])
    second.unmount()
  })

  it('shows what was prepared, first on Hand-off', async () => {
    const { source } = qa({ environment: ENVIRONMENT })
    const app = render(<App source={source} initial={{ pr: 7 }} size={{ columns: 120, rows: 40 }} />)
    const { frame, press } = drive(app)
    await settle()
    await press('1')
    const shown = frame()
    expect(shown).toMatch(/Prepared environment[\s\S]*App: http:\/\/localhost:4100, login ana@example.test[\s\S]*Cases/)
    expect(shown).toContain('M1: http://localhost:4100/tasks/3')
    app.unmount()
  })
})

describe('keys with ctrl in a prompt', () => {
  it('picks no dismissal kind on ctrl-n or ctrl-d, and confirms no run command on ctrl-y', async () => {
    const going: FixtureRun = { id: '7-3', review: codeReview(), state: 'active', createdAt: '2026-11-22T08:15:00.000Z' }
    const { source, decisions, acted } = twoRuns([going])
    const app = render(<App source={source} initial={{ pr: 7, run: '7-1' }} size={SIZES[0]} />)
    const { frame, press } = drive(app)
    await settle()
    await press('1')
    expect(await press('d')).toContain('Why dismiss it?')
    // ctrl-d and ctrl-n arrive as d and n with ctrl: neither is decided nor not-worth-it.
    expect(await press('\u0004')).not.toContain('Where it was decided')
    expect(await press('\u000E')).not.toContain('Why (optional)')
    await press(KEY.enter)
    expect(decisions).toEqual([])
    await press(KEY.escape)
    // ctrl-y is not y: the run is left as it is.
    expect(await press('x')).toContain('Cancel run 7-3?')
    expect(await press('\u0019')).toContain('run 7-3 left as it is')
    expect(acted).toEqual([])
    expect(frame()).not.toContain('cancelled')
    app.unmount()
  })
})

describe('history and the review, kept in step', () => {
  it('counts a dismissed finding as dismissed, in history and on the Findings tab, and says so when all are decided', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    const dismissed = await press('d', 'n', KEY.enter)
    expect(dismissed).toMatch(/Findings 4 /)
    expect(await press('r')).toMatch(/PR #7\s+1 run\s+standard\s+finished\s+4 open · 1 dismissed/)
    app.unmount()

    // Every finding dismissed: decided, not "no findings".
    const all = fixtureSource([{ id: '7-1', review: codeReview() }])
    const again = render(<App source={all.source} initial={{ pr: 7 }} size={SIZES[0]} />)
    const view = drive(again)
    await settle()
    for (const f of codeReview().findings) await all.source.decide('7-1', [f.findingId], 'dismiss', undefined, 'not-worth-it')
    const history = await view.press('r')
    expect(history).toContain('✓ 5 dismissed')
    expect(history).not.toContain('no findings')
    again.unmount()
  })

  it('keeps an interrupted review in Still going and a cancelled one in Finished, and the cursor on the review x cancelled', async () => {
    const runs: FixtureRun[] = [
      { id: '7-1', review: codeReview() },
      { id: '8-1', review: codeReview(), state: 'interrupted', createdAt: '2026-11-22T08:00:00.000Z' },
      { id: '10-1', review: codeReview(), state: 'active', createdAt: '2026-11-19T08:00:00.000Z' },
      { id: '11-1', review: codeReview(), state: 'abandoned', createdAt: '2026-11-18T08:00:00.000Z' },
    ]
    const { source, acted } = fixtureSource(runs)
    // As run cancel does: the run is cancelled when the list is read again.
    const act = source.act
    source.act = async (id, command) => { runs.find((run) => run.id === id)!.state = 'abandoned'; return act(id, command) }
    const app = render(<App source={source} size={SIZES[0]} />)
    const { frame, press } = drive(app)
    await settle()
    const list = frame()
    expect(list).toMatch(/Still going 2[\s\S]*PR #8\s+1 run\s+standard\s+! interrupted[\s\S]*PR #10[\s\S]*Finished 2[\s\S]*PR #7[\s\S]*PR #11\s+1 run\s+standard\s+! cancelled\s+no report · cancelled/)
    // PR #10, second in Still going, is cancelled: it moves to the end of Finished, and stays selected.
    await press('j')
    expect(await press('x')).toContain('Cancel run 10-1?')
    const after = await press('y')
    expect(acted).toEqual([{ id: '10-1', command: 'cancel' }])
    expect(after).toMatch(/Still going 1[\s\S]*Finished 3[\s\S]*PR #7[\s\S]*› PR #10\s+1 run\s+standard\s+! cancelled[\s\S]*PR #11/)
    // x on the interrupted review reaches its run.
    expect(await press('k', 'k', 'x')).toContain('Cancel run 8-1?')
    app.unmount()
  })

  it('opens the latest report on its report, not on the stages of a newer run still going', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }, { id: '7-2', review: codeReview(), state: 'active', createdAt: '2026-11-22T08:00:00.000Z' }])
    const app = render(<App source={source} home size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    const report = await press('3')
    expect(report).toContain('review  ›  PR #7')
    expect(report).toContain('Tenant check is skipped on the retry path')
    app.unmount()
  })

  it('opens history with why when a review can\'t be read, from Home too', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    // Read before it breaks: history still lists it.
    const targets = source.targets()
    source.targets = () => targets
    source.openTarget = () => { throw new Error('reviewkit ui: PR #7 can\'t be read now') }
    const app = render(<App source={source} home size={SIZES[0]} />)
    const { press } = drive(app)
    await settle()
    const shown = await press('3')
    expect(shown).toContain('reviewkit  history')
    expect(shown).toContain("reviewkit ui: PR #7 can't be read now")
    app.unmount()
  })
})

describe('a reload under the cursor', () => {
  it('keeps the selected finding selected when another process adds rows above it', async () => {
    const review = codeReview()
    const { source } = fixtureSource([{ id: '7-1', review }])
    let mark = 0
    source.changeMark = () => String(mark)
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} pollMs={20} />)
    const { frame, press } = drive(app)
    await settle()
    const chosen = (text: string) => text.split('\n').find((line) => /›\s+[HML]\s/.test(line))
    const moved = await press(KEY.down)
    expect(chosen(moved)).toContain('A retry can save twice')
    // A newer run (an agent's, another terminal's) raised a blocker: it sorts above the selected row.
    review.findings.unshift({ ...review.findings[0], findingId: '99999999-1111-4111-8111-999999999999', title: 'Inserted above the cursor' })
    mark++
    for (let i = 0; i < 20 && !frame().includes('Inserted above'); i++) await settle()
    expect(frame()).toContain('Inserted above')
    expect(chosen(frame())).toContain('A retry can save twice')
    // Moving goes on from the row drawn selected.
    expect(chosen(await press(KEY.down))).toContain('Timeout error is swallowed')
    app.unmount()
  })
})

describe('the Summary tab', () => {
  const longBullet = 'Retries a timed-out save once with the same idempotency key, so a slow network never leaves the person with two copies of the same task or a task that silently vanished.'
  const withSummary = (size: Size, review = codeReview()) => open(review, size, { summary: true })

  it('is the first tab, where a review opens: what the PR does, then how it is built, and the findings one tab on', async () => {
    const { app, frame, press } = withSummary(SIZES[0])
    await settle()
    const first = frame()
    fits(first, SIZES[0])
    expect(first).toMatch(/Summary {3}Findings 5 {3}Reading guide 8 {3}Runs 1 {3}Stages/)
    expect(first).toContain('What this PR does')
    expect(first).toContain('Save tasks with retry handling.')
    expect(first).toContain('A timed-out save is retried once with the same idempotency key.')
    expect(first).toContain('How it\'s built')
    expect(first).toContain('Retry saving')
    expect(first).not.toContain('Blockers')
    // The findings are one tab on, with their own keys.
    expect(await press('l')).toContain('Blockers')
    expect(await press('h')).toContain('What this PR does')
    app.unmount()
  })

  it('shows where a change is and what explains it under the list, and opens its place in the editor', async () => {
    const { app, press } = withSummary(SIZES[0])
    await settle()
    // The two bullets, then the change.
    const change = await press('j', 'j')
    expect(paneText(change)).toContain('src/task.ts:12')
    expect(paneText(change)).toContain('Explained by')
    expect(paneText(change)).toContain('Intent: recover from timeouts')
    // The bullets have nothing more to say: they are shown whole.
    const bullet = await press('k')
    expect(paneText(bullet)).toContain('Nothing more to show for this row.')
    app.unmount()
  })

  it('wraps a long bullet whole, never cutting it, and keeps every row inside the terminal', async () => {
    const review = codeReview()
    review.summary = [longBullet, 'Short one.']
    for (const size of SIZES) {
      const { app, frame } = withSummary(size, review)
      await settle()
      const shown = frame()
      fits(shown, size)
      // Whole: every word is on screen, even where it wrapped.
      const text = flat(paneText(shown))
      expect(text).toContain('so a slow network never leaves the person with two copies of the same task or a task that silently vanished.')
      expect(text).toContain('Short one.')
      expect(shown).toMatchSnapshot(`summary ${size.columns}x${size.rows}`)
      app.unmount()
    }
  })

  it('copies the whole tab with C as Markdown, bullets and changes with their place', async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }], { summary: true })
    const copied: { text: string; name: string }[] = []
    const app = render(<App source={source} initial={{ pr: 7 }} size={SIZES[0]} copy={(text, name) => { copied.push({ text, name }); return { program: 'xclip' } }} />)
    await settle()
    app.stdin.write('C')
    await settle()
    expect(copied).toHaveLength(1)
    expect(copied[0].name).toBe('reviewkit-pr-7-summary.md')
    expect(copied[0].text).toContain('### What this PR does')
    expect(copied[0].text).toContain('- **Save tasks with retry handling.**')
    expect(copied[0].text).toContain('### How it\'s built')
    expect(copied[0].text).toMatch(/- \*\*Retry saving\*\*\n {2}- Where: src\/task\.ts:12\n {2}- Explained by: Intent: recover from timeouts/)
    app.unmount()
  })

  it('is the first tab of a QA run too, ahead of the hand-off, and a review without a summary has no such tab', async () => {
    const qa = withSummary(SIZES[0], qaReview())
    await settle()
    expect(qa.frame()).toMatch(/Summary {3}Hand-off/)
    expect(qa.frame()).toContain('What the change should do')
    expect(qa.frame()).toContain('Saving a task retries once after a timeout.')
    qa.app.unmount()
    const bare = open(codeReview(), SIZES[0])
    await settle()
    expect(bare.frame()).not.toContain('Summary')
    expect(bare.frame()).toMatch(/Findings 5 {3}Reading guide 8/)
    bare.app.unmount()
  })

  it('filters its rows with /', async () => {
    const { app, press } = withSummary(SIZES[0])
    await settle()
    const filtered = await press('/', 'i', 'd', 'e', 'm', KEY.enter)
    expect(filtered).toContain('A timed-out save is retried once')
    expect(filtered).not.toContain('Save tasks with retry handling.')
    app.unmount()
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
