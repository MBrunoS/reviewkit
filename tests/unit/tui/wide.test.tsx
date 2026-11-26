// The layouts a wide terminal gets: the labelled sidebar, the report's details pane beside its list,
// and run progress with its budget in a pane of its own.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import type { RunSummary } from '../../../scripts/tui/source'
import { bottomTitle, codeReview, fixtureSource, qaReview, withColumns } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t', shiftTab: '\u001B[Z' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

/** Every line of a frame fits the width, and the frame the height. */
function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}


describe.each([{ columns: 160, rows: 42 }, { columns: 190, rows: 50 }])('a wide terminal, $columns×$rows', (size) => {
  it('shows the report with the selected finding in a pane under the list, switches tabs with h/l, and moves focus with tab and esc', () => withColumns(size.columns, async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }])
    const copied: string[] = []
    const app = render(<App source={source} initial={source.open('7-1')} repo="tasks · main" size={size} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    const first = frame()
    fits(first, size)
    expect(first).toContain('⌂  Home')
    // No New review in the sidebar: ctrl-n starts one from any screen.
    expect(first).not.toContain('New review')
    expect(first.split('\n').map((line) => /(⌂|▶|▤|↺|⚙) {2}(\w+)/.exec(line)?.[2]).filter(Boolean)).toEqual(['Home', 'Review', 'History', 'Settings'])
    expect(first).toMatch(/Reading guide +8/)
    expect(bottomTitle(first)).toBe('Tenant check is skipped on the retry path')
    expect(first).toContain('Call assertTenant() before the retry branch')
    // The details follow the selection.
    const second = await press('j')
    expect(bottomTitle(second)).toBe('A retry can save twice')
    expect(second).toContain('Deduplicate requests with a stable key.')
    // tab: the details, and back to the list; esc from the list: the sidebar, and esc again comes back.
    await press(KEY.tab)
    expect(await press('c')).toContain('copied A retry can save twice as Markdown')
    expect(copied[0]).toContain('**A retry can save twice**')
    await press(KEY.tab)
    expect(await press(KEY.escape)).toContain(' NAV ')
    expect(await press(KEY.escape)).toContain(' BROWSE ')
    // h and l switch tabs; enter goes into the details, and esc leaves them first, then the report.
    expect(await press('l')).toContain('Read closely')
    await press('h', 'j')
    expect(bottomTitle(frame())).toBe('Timeout error is swallowed')
    await press(KEY.enter, KEY.escape)
    expect(frame()).toContain('Timeout error is swallowed')
    expect(await press(KEY.escape)).toContain(' NAV ')
    fits(frame(), size)
    app.unmount()
  }))

  it('follows a run, with the selected stage in a pane under the stages, and fits every screen Home opens', () => withColumns(size.columns, async () => {
    const { source } = fixtureSource([{ id: '7-1', review: codeReview() }, { id: '7-2', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }])
    const going = { id: '9-1', state: 'active', subject: 'PR #9', pr: 9, target: 'pr-9', level: 'deep', codeFindings: true, createdAt: '2026-11-26T10:00:00.000Z', finishedAt: null, findings: 0, head: 'abc' } as RunSummary
    source.active = () => [going]
    source.progress = () => ({
      run: going, state: 'active', mode: 'interactive', activity: 'analyzing', createdAt: going.createdAt, finishedAt: null,
      stages: [
        { stage: 'plan', state: 'done', startedAt: '2026-11-26T10:00:00.000Z', endedAt: '2026-11-26T10:00:20.000Z', waitingOn: [], ready: false },
        { stage: 'audit', state: 'running', startedAt: '2026-11-26T10:00:20.000Z', waitingOn: [], ready: false },
        { stage: 'report', state: 'pending', waitingOn: ['audit'], ready: false },
      ],
      budget: { tokens: 400_000, used: 100_000, measured: true, recorded: null, state: 'within', decision: null, checkpoint: false, optionalPending: [] },
      revert: { state: 'waiting', text: 'starts before the audit' },
    } as never)
    source.measure = async () => ({ used: 100_000, gaps: [] })
    const app = render(<App source={source} home repo="tasks · main" size={size} pollMs={600_000} measureMs={600_000} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    await settle()
    fits(frame(), size)
    expect(frame()).toContain('What do you want to do now?')
    const progress = await press('2')
    await settle()
    fits(progress, size)
    expect(bottomTitle(frame())).toBe('Plan')
    expect(frame()).toMatch(/State +✓ done/)
    expect(bottomTitle(await press('j'))).toBe('Audit')
    expect(frame()).toMatch(/State +▶ running/)
    for (const keys of [[KEY.escape, '2'], [']'], ['\u0010'], [KEY.escape, KEY.escape, 'r'], ['?'], [KEY.escape, KEY.escape, 's']]) fits(await press(...keys), size)
    app.unmount()
  }))
})
