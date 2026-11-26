import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Mark, Review } from '../../../scripts/tui/model'
import type { Decision, OpenedRun, ReviewSource, RunSummary } from '../../../scripts/tui/source'

const fixtures = join(__dirname, '..', '..', 'fixtures', 'reviews-v0.8')
export const codeReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'code-review.json'), 'utf8'))
export const qaReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'testing-final.json'), 'utf8'))

/** Terminal escapes a hostile review could carry: clipboard write, a disguised hyperlink, colour, hidden text, clear screen, an 8-bit CSI, a title change. */
export const PAYLOADS = {
  clipboard: '\u001B]52;c;ZXZpbA==\u0007',
  link: '\u001B]8;;https://evil.example\u0007click here\u001B]8;;\u0007',
  red: '\u001B[31mred\u001B[0m',
  hidden: '\u001B[8mhidden\u001B[28m',
  clear: '\u001B[2J\u001B[H',
  csi8: '\u009B31m',
  title: '\u001B]0;pwned\u001B\\',
  format: 'zero\u200Dwidth\u202Ebidi\u2066iso\u2069\uFEFFbom\u061Cmark',
} as const
const evil = Object.values(PAYLOADS).join(' ')

/** The code review with escapes in every kind of text the browser draws. */
export function hostileReview(): Review {
  const review = codeReview()
  review.title = `Save tasks ${evil}`
  const [first] = review.findings
  Object.assign(first, { title: `Tenant ${evil}`, what: evil, reason: evil, fix: `Fix ${evil}`, quote: evil, evidence: { kind: 'proof', text: evil } })
  if ('path' in first) first.path = `src/api/tasks.ts${PAYLOADS.red}`
  review.readingGuide![0].evidence = [`Guide ${evil}`]
  return review
}

/** What must never reach the terminal from review text: OSC strings, a clear, hidden text, an 8-bit CSI, the payload's own colour, invisible format characters. */
export const INJECTED = /\u001B\]|\u001B\[2J|\u001B\[8m|\u009B|\u001B\[31mred|[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/

/** A ReviewSource over fixture reviews instead of the state database; it records the decisions asked of it. */
export function fixtureSource(runs: { id: string; review: Review; finishedAt?: string }[]) {
  const decisions: { id: string; findingIds: string[]; decision: Decision; reason?: string; kind?: string }[] = []
  const marks = new Map<string, Map<string, Mark>>()
  const summary = ({ id, review, finishedAt }: (typeof runs)[number]): RunSummary => ({
    id, state: 'finished', subject: review.subject.pullRequest ? `PR #${review.subject.pullRequest}` : 'commit', pr: review.subject.pullRequest ?? -1,
    target: `pr-${review.subject.pullRequest}`, level: review.level ?? 'standard',
    ...(review.purpose === 'testing' ? { label: 'QA', codeFindings: false } : { codeFindings: true }),
    createdAt: '2026-11-20T09:40:00.000Z', finishedAt: finishedAt ?? '2026-11-20T10:00:00.000Z', findings: review.findings.length,
    head: review.subject.head,
  })
  const source: ReviewSource = {
    root: '/nonexistent-checkout',
    recent: () => runs.map(summary),
    active: () => [],
    progress(id) {
      const run = runs.find((r) => r.id === id)
      if (!run) throw new Error(`no run ${id}`)
      throw new Error('fixture runs have no progress')
    },
    measure: async () => ({ used: null, gaps: [] }),
    open(id): OpenedRun {
      const run = runs.find((r) => r.id === id)
      if (!run) throw new Error(`no run ${id}`)
      return { run: summary(run), review: run.review, marks: new Map(marks.get(id)) }
    },
    async decide(id, findingIds, decision, reason, kind) {
      decisions.push({ id, findingIds, decision, reason, kind })
      const byRun = marks.get(id) ?? new Map<string, Mark>()
      for (const f of findingIds) byRun.set(f, { decision: decision === 'file' ? 'filed' : 'dismissed', ...(kind ? { kind } : {}), ...(reason ? { reason } : {}) })
      marks.set(id, byRun)
      return [`run ${id}: ${findingIds.length} finding ${decision === 'file' ? 'filed' : 'dismissed'}${kind ? ` (${kind})` : ''}`]
    },
    close() {},
  }
  return { source, decisions }
}

/**
 * The columns of a frame's rightmost pane: where the rule under its title runs
 * (`━━──────`), which is exactly the pane's inner width. Undefined when no pane
 * has a rule (a frame drawn without panes).
 */
export function rightPane(frame: string): [number, number] | undefined {
  for (const line of frame.split('\n')) {
    const last = [...line.matchAll(/[━─]{4,}/g)].at(-1)
    if (last) return [last.index!, last.index! + last[0].length]
  }
  return undefined
}

/** The title of the frame's bottom pane: the row over the last rule, without what its right end says. */
export function bottomTitle(frame: string): string | undefined {
  const lines = frame.split('\n')
  let at = -1
  let from = 0
  lines.forEach((line, i) => { const m = /[━─]{4,}/.exec(line); if (m) { at = i; from = m.index } })
  return at > 0 ? lines[at - 1].slice(from).trim().split(/\s{2,}/)[0] : undefined
}

/** The title of the frame's rightmost pane, its focus mark aside. */
export function rightTitle(frame: string): string | undefined {
  const at = rightPane(frame)
  const lines = frame.split('\n')
  const rule = lines.findIndex((line) => /[━─]{4,}/.test(line))
  return at && rule > 0 ? lines[rule - 1].slice(at[0], at[1]).replace(/^[▍\s]+/, '').trimEnd() : undefined
}

/**
 * The text of a frame's rightmost pane, lines joined and runs of whitespace
 * made one space: what a pane says, whatever the width wrapped it at.
 */
export function paneText(frame: string): string {
  return paneLines(frame).join(' ').replace(/\s+/g, ' ')
}

/** `text` with its runs of whitespace made one space, to look for in paneText. */
export const flat = (text: string): string => text.replace(/\s+/g, ' ')

/** The inside of each line's rightmost pane, exactly: the columns under its rule. */
export function paneLines(frame: string): string[] {
  const at = rightPane(frame)
  return frame.split('\n').map((line) => (at ? line.slice(at[0], at[1]) : line.replace(/^\s{2}/, '')))
}

/**
 * ink-testing-library's stdout says it is 100 columns, and Ink draws nothing
 * right of that correctly: give it `columns` while `run` runs, then put it back.
 */
export async function withColumns<T>(columns: number, run: () => Promise<T>): Promise<T> {
  const { render } = await import('ink-testing-library')
  const probe = render(null as never)
  const proto = Object.getPrototypeOf(probe.stdout) as object
  probe.unmount()
  const before = Object.getOwnPropertyDescriptor(proto, 'columns')!
  Object.defineProperty(proto, 'columns', { get: () => columns, configurable: true })
  try {
    return await run()
  } finally {
    Object.defineProperty(proto, 'columns', before)
  }
}
