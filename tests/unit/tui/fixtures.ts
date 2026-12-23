import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findingCounts, type Mark, type Review } from '../../../scripts/tui/model'
import type { Decision, MergedFinding, OpenedRun, HandoffOptions, HandoffStatus, ReviewSource, RunCommand, RunSummary, SendRequest, TargetSummary } from '../../../scripts/tui/source'

const fixtures = join(__dirname, '..', '..', 'fixtures', 'reviews-v0.8')
export const codeReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'code-review.json'), 'utf8'))
export const qaReview = (): Review => JSON.parse(readFileSync(join(fixtures, 'testing-final.json'), 'utf8'))
/**
 * A review with a summary opens on its first tab, Summary. Most of these tests are about the findings, the
 * guide or the hand-off, and count on those tabs' places: they get the review without its summary, as a
 * trivial change has none. The tests of the Summary tab keep it.
 */
export const withoutSummary = (review: Review): Review => ({ ...review, summary: [], changes: [] })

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
  review.summary = [`Summary ${evil}`]
  review.changes![0] = { ...review.changes![0], change: `Change ${evil}`, explainedBy: `Because ${evil}`, locations: [{ ...review.changes![0].locations[0], path: `src/task.ts${PAYLOADS.red}` }] }
  const [first] = review.findings
  Object.assign(first, { title: `Tenant ${evil}`, what: evil, reason: evil, fix: `Fix ${evil}`, quote: evil, evidence: { kind: 'proof', text: evil } })
  if ('path' in first) first.path = `src/api/tasks.ts${PAYLOADS.red}`
  review.readingGuide![0].evidence = [`Guide ${evil}`]
  return review
}

/** What must never reach the terminal from review text: OSC strings, a clear, hidden text, an 8-bit CSI, the payload's own colour, invisible format characters. */
export const INJECTED = /\u001B\]|\u001B\[2J|\u001B\[8m|\u009B|\u001B\[31mred|[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/

/** One run of a fixture source: a finished review by default; `state` makes it one still going (with no review to read). */
export interface FixtureRun {
  id: string
  review: Review
  finishedAt?: string
  state?: RunSummary['state']
  level?: string
  head?: string
  createdAt?: string
  /** What the finished run still asks of you (#158), as the source words it. */
  tasks?: string
  /** The app a hand-off prepared: its state, and the Prepared environment section it wrote. */
  handoff?: 'preparing' | 'ready'
  environment?: string
  /** What the hand-off panel reads (source.handoffStatus); else made from `handoff` and `environment`. Tests change it to move the preparation on. */
  handoffStatus?: HandoffStatus
}

/**
 * A ReviewSource over fixture reviews instead of the state database; it records
 * the decisions and the run commands asked of it. A run's target is the number
 * its id starts with (`7-2` is PR 7). A target's findings merge as
 * targetFindings does, by finding id: each once, the newest run that raised it
 * giving its details, and one the newest finished code review no longer has
 * resolved by it. `undecidable` finding ids have nowhere to record a decision.
 * `refusals` are what finishRefusal says, by run.
 */
export function fixtureSource(given: FixtureRun[], { undecidable = [], refusals = {}, summary: keepSummary = false }: { undecidable?: string[]; refusals?: Record<string, string>; /** Keep the reviews' summaries, so they open on Summary (withoutSummary says why they are dropped). */ summary?: boolean } = {}) {
  // The runs themselves stay the caller's (tests change a run's state after this), only their reviews are swapped.
  const runs = given
  if (!keepSummary) for (const run of runs) run.review = withoutSummary(run.review)
  const decisions: { id: string; findingIds: string[]; decision: Decision; reason?: string; kind?: string }[] = []
  const acted: { id: string; command: RunCommand }[] = []
  const checked: { id: string; checkId: string; status: string; note?: string }[] = []
  const handoffs: { id: string; options?: HandoffOptions }[] = []
  const removed: number[] = []
  const previewed: SendRequest[] = []
  const sent: { request: SendRequest; token: string }[] = []
  const marks = new Map<string, Map<string, Mark>>()
  const prOf = (run: FixtureRun) => Number(run.id.split('-')[0]) || (run.review.subject.pullRequest ?? -1)
  const summary = (run: FixtureRun): RunSummary => {
    const { id, review, finishedAt, state = 'finished' } = run
    return {
      id, state, subject: `PR #${prOf(run)}`, pr: prOf(run),
      target: `pr-${prOf(run)}`, level: run.level ?? review.level ?? 'standard',
      ...(review.purpose === 'testing' ? { label: 'QA', codeFindings: false } : { codeFindings: true }),
      createdAt: run.createdAt ?? '2026-11-20T09:40:00.000Z', finishedAt: state === 'finished' ? finishedAt ?? '2026-11-20T10:00:00.000Z' : null, findings: state === 'finished' ? review.findings.length : 0,
      head: run.head ?? review.subject.head,
      ...(run.handoff ? { handoff: run.handoff } : {}),
    }
  }
  const seqOf = (id: string) => Number(id.split('-').pop())
  const ofTarget = (pr: number) => runs.filter((run) => prOf(run) === pr).sort((a, b) => seqOf(a.id) - seqOf(b.id))
  const open = (id: string): OpenedRun => {
    const run = runs.find((r) => r.id === id)
    if (!run) throw new Error(`no run ${id}`)
    if ((run.state ?? 'finished') !== 'finished') throw new Error(`run ${id} is ${run.state}`)
    return { run: summary(run), review: run.review, marks: new Map(marks.get(id)), ...(run.tasks ? { tasks: run.tasks } : {}), ...(run.environment ? { environment: run.environment } : {}) }
  }
  const ref = (run: FixtureRun) => ({ id: run.id, head: run.head ?? run.review.subject.head })
  const source: ReviewSource = {
    root: '/nonexistent-checkout',
    recent: () => runs.filter((run) => (run.state ?? 'finished') === 'finished').map(summary),
    active: () => runs.filter((run) => (run.state ?? 'finished') !== 'finished').map(summary),
    progress(id) {
      const run = runs.find((r) => r.id === id)
      if (!run) throw new Error(`no run ${id}`)
      throw new Error('fixture runs have no progress')
    },
    measure: async () => ({ used: null, gaps: [] }),
    open,
    async decide(id, findingIds, decision, reason, kind) {
      decisions.push({ id, findingIds, decision, reason, kind })
      const byRun = marks.get(id) ?? new Map<string, Mark>()
      if (decision === 'reopen') {
        for (const f of findingIds) byRun.delete(f)
        marks.set(id, byRun)
        return [`run ${id}: ${findingIds.length} finding reopened`]
      }
      for (const f of findingIds) byRun.set(f, { decision: decision === 'file' ? 'filed' : 'dismissed', ...(kind ? { kind } : {}), ...(reason ? { reason } : {}) })
      marks.set(id, byRun)
      return [`run ${id}: ${findingIds.length} finding ${decision === 'file' ? 'filed' : 'dismissed'}${kind ? ` (${kind})` : ''}`]
    },
    async recordCheck(id, checkId, status, note) {
      const run = runs.find((r) => r.id === id)
      const check = run?.review.manualChecks?.find((one) => one.id === checkId)
      if (!run || !check) throw new Error(`run ${id} has no manual check ${checkId}`)
      if (status === 'fail' && !note) throw new Error('a fail needs --note: say what you saw')
      checked.push({ id, checkId, status, ...(note ? { note } : {}) })
      check.result = { status, notes: note ?? '', checkedBy: 'via the TUI' }
      return [`run ${id}: ${checkId} recorded as ${status}${note ? ` (${note})` : ''}`]
    },
    targets() {
      const prs = [...new Set(runs.map(prOf))]
      return prs.map((pr): TargetSummary => {
        const opened = source.openTarget(pr)
        const reviewed = opened.runs.some((run) => run.codeFindings && run.state === 'finished')
        return {
          pr, target: `pr-${pr}`, subject: `PR #${pr}`, runs: [...opened.runs].reverse(),
          ...(reviewed ? { findings: findingCounts(opened.findings) } : {}),
          lastActive: opened.runs.map((run) => run.finishedAt ?? run.createdAt).sort().at(-1)!,
        }
      }).sort((a, b) => b.lastActive.localeCompare(a.lastActive))
    },
    openTarget(pr) {
      const all = ofTarget(pr)
      if (!all.length) throw new Error(`no review of PR #${pr}`)
      const code = all.filter((run) => run.review.purpose !== 'testing' && (run.state ?? 'finished') === 'finished')
      const findings: MergedFinding[] = []
      for (const run of code) {
        for (const f of run.review.findings) {
          const known = findings.find((one) => one.track === f.findingId)
          const mark = marks.get(run.id)?.get(f.findingId)
          const merged: MergedFinding = {
            findingId: f.findingId, rule: f.rule, models: [], track: f.findingId, fingerprint: f.findingId,
            status: known ? 'still there' : 'new', open: true,
            firstRaised: known?.firstRaised ?? ref(run), lastRaised: ref(run),
            ...(mark ?? known?.decision ? { decision: mark ? { status: mark.decision, run: run.id, findingId: f.findingId, ...(mark.reason ? { reason: mark.reason } : {}), ...(mark.kind ? { dismissalKind: mark.kind as never } : {}) } : known!.decision! } : {}),
            decideOn: undecidable.includes(f.findingId) ? null : { run: run.id, findingId: f.findingId },
            detail: f,
          }
          if (known) findings.splice(findings.indexOf(known), 1, merged)
          else findings.push(merged)
        }
      }
      const newest = code.at(-1)
      for (const f of findings) {
        if (newest && !newest.review.findings.some((one) => one.findingId === f.track)) Object.assign(f, { status: 'resolved', open: false, resolvedBy: ref(newest) })
        else if (f.decision) Object.assign(f, { status: f.decision.status, open: f.decision.status === 'filed' })
      }
      const latest = all.filter((run) => (run.state ?? 'finished') === 'finished').at(-1)
      return {
        pr, target: `pr-${pr}`, subject: `PR #${pr}`,
        runs: all.map((run) => ({ ...summary(run), incremental: false })),
        findings, codeReview: all.some((run) => run.review.purpose !== 'testing'),
        ...(latest ? { latest: open(latest.id) } : {}),
      }
    },
    finishRefusal: (id) => refusals[id],
    async act(id, command) {
      acted.push({ id, command })
      return [`run ${id}: ${command === 'cancel' ? 'cancelled' : 'finished'}`]
    },
    async remove(pr) {
      const mine = ofTarget(pr)
      if (!mine.length) throw new Error('that review is already gone')
      const going = mine.find((run) => (run.state ?? 'finished') !== 'finished' && run.state !== 'abandoned')
      if (going) throw new Error(`run ${going.id} is still going: open it and stop it (x) first`)
      for (const run of mine) runs.splice(runs.indexOf(run), 1)
      removed.push(pr)
    },
    async handoff(id, options) {
      handoffs.push({ id, ...(options ? { options } : {}) })
      return 'running'
    },
    handoffStatus(id) {
      const run = runs.find((r) => r.id === id)
      if (!run) throw new Error(`no run ${id}`)
      return run.handoffStatus ?? { state: run.handoff ?? 'none', log: [], ...(run.handoff === 'ready' && run.environment ? { environment: run.environment } : {}) }
    },
    // What post|issue --json would print: a body made from the request, so a test can tell what was previewed.
    async preview(request) {
      previewed.push(request)
      const run = runs.find((r) => r.id === request.run)
      if (!run) throw new Error(`no run ${request.run}`)
      const body = request.kind === 'post' && request.text !== undefined ? request.text
        : request.kind === 'post'
        ? `## Review of PR #${prOf(run)}\n\n${(request.findingIds.length ? request.findingIds : run.review.findings.map((f) => f.findingId)).map((id) => `- ${id}`).join('\n')}\n`
        : `Steps for ${request.draft}.\n`
      return {
        kind: request.kind, run: run.id, repository: 'example/tasks', body, files: request.kind === 'post' ? request.findingIds : [], token: `tok-${previewed.length}`,
        ...(request.kind === 'post' ? { pr: prOf(run), event: request.event ?? 'comment' } : { title: `Issue from ${request.draft}`, label: null }),
      }
    },
    async send(request, token) {
      sent.push({ request, token })
      return request.kind === 'post' ? [`run ${request.run}: posted on PR #7: https://github.com/example/tasks/pull/7#issuecomment-1`] : [`run ${request.run}: filed issues/${request.draft}: https://github.com/example/tasks/issues/41`]
    },
    close() {},
  }
  return { source, decisions, acted, checked, previewed, sent, handoffs, removed }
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
