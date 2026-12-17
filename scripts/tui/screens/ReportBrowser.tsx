/**
 * A target's review (#124, #154): every run of a PR, commits, a commit or
 * uncommitted work, as one review. Its tabs: the findings of all its runs,
 * merged (each once, with the run that raised it, the resolved ones kept at
 * the end), the newest finished run's reading guide and hand-off, and its
 * runs as a timeline; Stages is RunProgress. Tall enough, the selected row's
 * details sit in a pane under the list; shorter, enter expands it in place.
 * `f` and `d` record the reviewer's decision through the same function as
 * `finding file|dismiss`, on the run where it is recorded (decideOn), and
 * `U` undoes it as `finding reopen` does, on the run that holds it; `c`
 * copies the selected row as Markdown, and `C` the whole tab; `x`, `F` and `R`
 * cancel, finish or hand back a run (run-commands.tsx). `p`, `P` and `i` post
 * a finding or the review on the PR, or file an issue draft (#158): each
 * shows exactly what `reviewkit post|issue` would send, and sends that only
 * on `y`, with the token of the text on screen. `a` copies the short prompt
 * that hands the review to your own agent (`reviewkit guide run`), and `A`
 * opens Claude Code or Codex here with it, then comes back (#158).
 */
import { useRef, useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import stringWidth from 'string-width'
import { checkoutFile, openInEditor } from '../editor'
import { copiedMessage } from '../clipboard'
import { launchAgent } from '../../review/agent-guide'
import { onPath } from '../../review/proc'
import { withoutSession } from '../../review/process-group'
import { beginMarker, endMarker } from '../../review/actions'
import type { Host } from '../../review/settings'
import { findingCounts, layoutOf, mergedFindingMarkdown, mergedFindingsMarkdown, mergedTitle, safeText, subjectText, verdictOf, wrap, type Review } from '../model'
import type { OpenedTarget, ReviewSource, RunSummary, SendPreview, SendRequest } from '../source'
import { ACCENT, C, MUTED, riskTone, TONE } from '../theme'
import { useRunCommands } from '../run-commands'
import { runLevelText, shortRun } from '../history'
import { detailRows, itemMarkdown, layout, sectionsMarkdown, type Section } from '../components/List'
import { guideSections, handoffSections, mergedId, mergedMark, mergedSections, runSections, summarySections } from '../components/tabs'
import { Viewport, type Row } from '../components/Viewport'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, badgeWidth, Pane, PANE_X, PANE_Y, type Tab } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import type { Command } from '../components/Palette'

export { edited } from '../components/input'
import { edited } from '../components/input'

/**
 * What the reviewer can do from here, by the command it runs. Only commands a
 * person types (`audience: 'user'` in cli.ts) may appear; a test checks it.
 * `c` and `C` run no command: they copy, and are listed in LOCAL_ACTIONS. The
 * run commands (x, F, R) are run-commands.tsx's.
 */
export const ACTIONS = [
  { key: 'ctrl-p', command: 'finding file', does: 'mark it filed: record that you filed it yourself elsewhere, and where (Mark as filed elsewhere, in the palette)' },
  { key: 'd', command: 'finding dismiss', does: 'dismiss it: contradicted, decided or not worth it' },
  { key: 'U', command: 'finding reopen', does: 'undo your decision on it: open again' },
  { key: 'm', command: 'manual', does: 'record a manual check\'s result: pass, fail or skip, with a note' },
  { key: 'p', command: 'post', does: 'post the selected finding on the PR, once you saw exactly what it sends' },
  { key: 'P', command: 'post', does: 'post the newest finished review on the PR, once you saw exactly what it sends' },
  { key: 'f', command: 'issue', does: 'file the issue draft the selected finding links to, once you saw exactly what it files' },
  { key: 'r', command: 'status', does: 'history: pick another review, finished or still going' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
] as const

/** What the report browser does without a command: copying to the clipboard. */
export const LOCAL_ACTIONS = [
  { key: 'c', does: 'copy the selected row as Markdown' },
  { key: 'C', does: 'copy the whole tab as Markdown' },
  { key: 'a', does: 'copy the prompt that hands the review to your agent (reviewkit guide run)' },
  { key: 'A', does: 'open Claude Code or Codex here with that prompt, then come back' },
] as const

/** The agents `A` can open, in the order it offers them. */
const AGENTS: { host: Host; name: string; key: string }[] = [
  { host: 'claude', name: 'Claude Code', key: 'c' },
  { host: 'codex', name: 'Codex', key: 'x' },
]

const KINDS = [
  { key: 'c', kind: 'contradicted', means: 'the code already handles it', ask: 'Where the code handles it, as path:line (required)' },
  { key: 'd', kind: 'decided', means: 'decided elsewhere: an ADR, a thread, a call', ask: 'Where it was decided: a link or a short note (required)' },
  { key: 'n', kind: 'not-worth-it', means: 'real, but not worth acting on', ask: 'Why (optional)' },
] as const

const RESULTS = [
  { key: 'p', status: 'pass', means: 'it behaves as the check says', ask: 'What you saw (optional)' },
  { key: 'f', status: 'fail', means: 'it doesn\'t', ask: 'What you saw (required)' },
  { key: 's', status: 'skip', means: 'you didn\'t check it', ask: 'Why you skipped it (optional)' },
] as const

/** Where a decision is recorded: the run, and the finding's id there. */
type DecideOn = { run: string; findingId: string }

type Mode =
  | { name: 'browse' }
  | { name: 'help' }
  | { name: 'filter' }
  | { name: 'kind'; on: DecideOn }
  | { name: 'reopen'; on: DecideOn }
  | { name: 'result'; run: string; check: string }
  | { name: 'note'; run: string; check: string; status: 'pass' | 'fail' | 'skip'; ask: string; text: string }
  | { name: 'reason'; on: DecideOn; action: 'file' | 'dismiss'; kind?: string; ask: string; text: string }
  | { name: 'preview'; request: SendRequest; preview: SendPreview; top: number }
  | { name: 'agent'; run: string; hosts: Host[] }

/** A draft a finding links to: `issues/<name>.md` in its `draft` text. */
const DRAFT = /issues\/([A-Za-z0-9_][\w.-]*\.md)/

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A tab as the spaces to the next stop of 8 columns, so a row's width is what the terminal draws. */
function expandTabs(line: string): string {
  if (!line.includes('\t')) return line
  let out = ''
  let column = 0
  for (const { segment } of graphemes.segment(line)) {
    if (segment === '\t') {
      const pad = 8 - (column % 8)
      out += ' '.repeat(pad)
      column += pad
    } else {
      out += segment
      column += stringWidth(segment)
    }
  }
  return out
}

/**
 * `text` cut into rows at most `width` columns wide, as the terminal draws
 * them (a CJK character or an emoji takes two), every character kept: the
 * preview shows exactly what is sent, and no row is cut off by the pane.
 */
export function hardWrap(text: string, width: number): string[] {
  const size = Math.max(2, width)
  return text.split('\n').flatMap((raw) => {
    const line = expandTabs(raw)
    if (!line) return ['']
    const rows: string[] = []
    let row = ''
    let used = 0
    for (const { segment } of graphemes.segment(line)) {
      const cells = stringWidth(segment)
      if (used + cells > size && row) {
        rows.push(row)
        row = ''
        used = 0
      }
      row += segment
      used += cells
    }
    rows.push(row)
    return rows
  })
}

/** The preview's title: where the text goes. */
export function previewTitle(preview: SendPreview): string {
  return preview.kind === 'post' ? `Post on PR #${preview.pr} in ${preview.repository}` : `File an issue in ${preview.repository}`
}

/** The body's rows from which the selected row's details get a pane under the list. */
export const DETAIL_FROM = 22

/** A finished run's report tabs: what it says the change does, the findings, the reading guide, and a QA run's hand-off or a code review's manual checks. */
export function tabsOf(review: Review | undefined): string[] {
  if (!review) return ['Report']
  const summary = review.summary?.length || review.changes?.length ? ['Summary'] : []
  if (layoutOf(review) === 'cases') return [...summary, 'Hand-off', 'Reading guide']
  return [...summary, 'Findings', 'Reading guide', ...(review.manualChecks?.length ? ['Manual checks'] : [])]
}

export const RUNS = 'Runs'
export const STAGES = 'Stages'

/**
 * A target's tabs: Findings, merged across its runs, when it has a finished
 * code review; the newest finished run's other report tabs; then Runs and
 * Stages.
 */
export function targetTabs(target: OpenedTarget): string[] {
  const reviewed = target.runs.some((run) => run.codeFindings && run.state === 'finished')
  const report = target.latest ? tabsOf(target.latest.review).filter((tab) => tab !== 'Findings') : []
  // The summary reads first, then the findings merged across runs, then the rest of the newest report.
  return [...report.filter((tab) => tab === 'Summary'), ...(reviewed ? ['Findings'] : []), ...report.filter((tab) => tab !== 'Summary'), RUNS, STAGES]
}

export function countOf(tab: string, target: OpenedTarget): number | undefined {
  const review = target.latest?.review
  // Those still open, as history counts them (findingFate): a dismissed or resolved finding is decided.
  if (tab === 'Findings') return findingCounts(target.findings).open
  if (tab === RUNS) return target.runs.length
  if (!review) return undefined
  if (tab === 'Reading guide') return review.readingGuide?.length ?? 0
  if (tab === 'Hand-off' || tab === 'Manual checks') return (review.testing?.cases.length ?? 0) + (review.manualChecks?.length ?? 0)
  return undefined
}

function sectionsOf(tab: string, target: OpenedTarget, width: number, stagesRun: string | undefined): Section[] {
  const review = target.latest?.review
  if (tab === 'Findings') return mergedSections(target.findings, width, { sources: new Set(target.findings.flatMap((f) => [f.firstRaised.id, f.lastRaised.id])).size > 1 })
  if (tab === RUNS) return runSections(target.runs, stagesRun)
  if (!review) return []
  if (tab === 'Summary') return summarySections(review)
  if (tab === 'Reading guide') return guideSections(review)
  if (tab === 'Hand-off' || tab === 'Manual checks') return handoffSections(review, target.latest?.environment)
  return []
}

function emptyText(tab: string, target: OpenedTarget, filter: string): string {
  const latest = target.latest
  if (filter) return `Nothing matches /${filter}. Esc clears the filter.`
  if (tab === 'Findings') return 'No findings: nothing to file or dismiss.'
  if (tab === RUNS) return 'No runs.'
  if (latest && !latest.review) return `Run ${latest.run.id} kept only its Markdown report: \`reviewkit report ${latest.run.id} --show\` prints it.`
  if (tab === 'Summary') return 'No summary for this run.'
  if (tab === 'Reading guide') return 'No reading guide for this run.'
  return 'No cases or checks to hand off.'
}

/** What the review screen keeps of its list tabs while another tab is open: each tab's cursor, by its name. */
export interface ReportMemory { cursors: Record<string, number> }

export function ReportBrowser({ target, source, width, height, onPick, onBack, onReload, onSettings, strip, tab, onTab, memory, stagesRun, onStages, commandRun }: {
  target: OpenedTarget
  /** The review screen's whole tab strip: the list tabs (targetTabs), then Stages. */
  strip: Tab[]
  /** The open tab, an index into `strip`, and how to open another: the review screen decides. */
  tab: number
  onTab: (index: number) => void
  memory?: ReportMemory
  source: ReviewSource
  width: number
  height: number
  /** History. */
  onPick: () => void
  /** esc with nothing left to undo: the screen this one was opened from, else history. */
  onBack?: () => void
  /** Read the target again: after a decision or a run command. */
  onReload: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
  /** The run whose stages Stages shows. */
  stagesRun?: string
  /** enter on a run of Runs: its stages. */
  onStages: (id: string) => void
  /** The run x, F and R act on off the Runs tab: the newest still going, else the newest. */
  commandRun?: RunSummary
}) {
  const { exit, suspendTerminal } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const tabName = strip[tab]?.label ?? strip[0].label
  const [cursors, setShownCursors] = useState<Record<string, number>>(() => ({
    // The Runs tab starts on the run whose stages are open, else the newest.
    [RUNS]: Math.max(0, [...target.runs].reverse().findIndex((run) => run.id === stagesRun)),
    ...memory?.cursors,
  }))
  const setCursors = (next: (all: Record<string, number>) => Record<string, number>) => setShownCursors((all) => {
    const now = next(all)
    if (memory) Object.assign(memory.cursors, now)
    return now
  })
  /** Each tab's selected row, by its id: what the cursor follows across a reload. */
  const selectedIds = useRef<Record<string, string>>({})
  const [expanded, setExpanded] = useState(false)
  const [filter, setFilter] = useState('')
  const [mode, setMode] = useState<Mode>({ name: 'browse' })
  const [pane, setPane] = useState<'list' | 'detail'>('list')
  const [detailTop, setDetailTop] = useState(0)
  const [message, setShown] = useState<Toast | undefined>()
  // Messages carry paths, editor errors and refusals: drawn only as safe text.
  const setMessage = (next: Toast | undefined) => setShown(next && { ...next, text: safeText(next.text) })
  const [busy, setBusy] = useState(false)

  const body = shellBody(width, height, hasNav)
  const split = body.height >= DETAIL_FROM
  const detailHeight = split ? Math.max(7, Math.min(14, Math.floor(body.height * 0.4))) : 0
  const listHeight = body.height - detailHeight
  const listInner = body.width - PANE_X
  const bodyHeight = Math.max(1, listHeight - PANE_Y)
  const sections = sectionsOf(tabName, target, listInner, stagesRun)
  const inline = expanded && !split
  const saved = cursors[tabName] ?? 0
  const build = (at: number) => layout(sections, { cursor: at, expanded: inline, width: listInner, filter, selectedBg: pane === 'list' ? C.selectedBg : undefined, foldable: !split })
  let built = build(saved)
  // The row last selected on this tab stays selected when the rows move under it: a reload that another process
  // caused (a newer run, an agent's decision) mustn't leave the cursor, and the next f, d or U, on another finding.
  const was = selectedIds.current[tabName]
  const followed = was !== undefined && built.items[saved]?.id !== was ? built.items.findIndex((item) => item.id === was) : -1
  // Else the filter may have left fewer items than the cursor's index: select the last.
  const cursor = followed >= 0 ? followed : Math.min(saved, Math.max(0, built.items.length - 1))
  if (cursor !== saved) built = build(cursor)
  const { rows, items, ranges } = built
  const selected = items[cursor]
  if (selected) selectedIds.current[tabName] = selected.id
  const setCursor = (next: (current: number) => number) => {
    setDetailTop(0)
    // From the row drawn selected, which may not be the saved index any more (followed above), to the row it then follows.
    const to = Math.max(0, Math.min(next(cursor), items.length - 1))
    if (items[to]) selectedIds.current[tabName] = items[to].id
    setCursors((all) => ({ ...all, [tabName]: to }))
  }
  const switchTo = (next: number) => {
    setDetailTop(0)
    onTab((next + strip.length) % strip.length)
  }

  // The selected merged finding, on Findings.
  const finding = tabName === 'Findings' ? target.findings.find((f) => mergedId(f) === selected?.id) : undefined
  // On Runs, the selected run; elsewhere the screen's.
  const runOf = tabName === RUNS ? target.runs.find((run) => run.id === selected?.id) : commandRun
  const runCommands = useRunCommands({ source, run: runOf, setToast: setMessage, copy, onChanged: onReload, stamp: target })

  const decide = (on: DecideOn, action: 'file' | 'dismiss' | 'reopen', reason?: string, kind?: string) => {
    setBusy(true)
    source.decide(on.run, [on.findingId], action, reason, kind)
      .then((lines) => { setMessage({ text: lines.join(' · '), tone: 'good' }); onReload() })
      .catch((error: unknown) => setMessage({ text: `refused: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }

  const recordCheck = (run: string, check: string, status: 'pass' | 'fail' | 'skip', note?: string) => {
    setBusy(true)
    source.recordCheck(run, check, status, note)
      .then((lines) => { setMessage({ text: lines.join(' · '), tone: 'good' }); onReload() })
      .catch((error: unknown) => setMessage({ text: `refused: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }

  const openEditor = async () => {
    const at = selected?.location
    if (!at) return setMessage({ text: 'Nothing to open here: this row has no path:line.' })
    const found = checkoutFile(source.root, at.path)
    if ('problem' in found) return setMessage({ text: found.problem, tone: 'warn' })
    let problem: string | undefined
    await suspendTerminal(() => { problem = openInEditor(found.file, at.line) })
    setMessage(problem ? { text: problem, tone: 'bad' } : { text: `opened ${at.path}:${at.line}` })
  }

  const copied = (what: string, text: string, name: string) => setMessage({ text: copiedMessage(what, copy(text, name), ' as Markdown'), tone: 'good' })
  /** Copies are named after the target: `reviewkit-pr-7-findings.md`. */
  const base = `reviewkit-${target.target}`
  /** The file a tab's rows are saved as when no clipboard program took them: `reading-guide`. */
  const slug = tabName.toLowerCase().replace(/[^a-z]+/g, '-')
  /** `c`: the selected row, a finding on Findings, a run, a file, a case or a check on the others. */
  const copyOne = () => {
    if (tabName === 'Findings') {
      if (!finding) return setMessage({ text: 'Nothing to copy here: select a finding first.' })
      return copied(mergedTitle(finding), mergedFindingMarkdown(finding, mergedMark(finding)), `${base}-${finding.findingId}.md`)
    }
    if (!selected) return setMessage({ text: 'Nothing to copy here: select a row first.' })
    copied(selected.title, itemMarkdown(selected), `${base}-${slug}-row.md`)
  }
  /** `C`: everything on the tab, every finding (the resolved ones marked) on Findings. */
  const copyAll = () => {
    if (tabName === 'Findings') {
      const n = target.findings.length
      return copied(`${n} finding${n === 1 ? '' : 's'}`, mergedFindingsMarkdown(target.subject, target.latest?.review, target.findings, mergedMark), `${base}-findings.md`)
    }
    if (!sections.some((section) => section.items.length)) return setMessage({ text: 'Nothing to copy here.' })
    copied(`the ${tabName.toLowerCase()}`, sectionsMarkdown(`${tabName}: ${target.latest?.review && tabName !== RUNS ? subjectText(target.latest.review) : target.subject}`, sections), `${base}-${slug}.md`)
  }
  /** Why f and d can't record a decision on the selected row, or undefined. */
  const undecidable = tabName !== 'Findings' ? 'not a finding' : !finding ? 'select a finding'
    : !finding.decideOn ? 'no finished run still has it to record it on' : undefined
  const startFile = () => finding?.decideOn && setMode({ name: 'reason', on: finding.decideOn, action: 'file', ask: 'Where you filed it: a link or a short note (optional)', text: '' })
  const startDismiss = () => finding?.decideOn && setMode({ name: 'kind', on: finding.decideOn })
  /** The manual check selected on Manual checks or Hand-off, by its id (`M2`). */
  const checkId = (tabName === 'Manual checks' || tabName === 'Hand-off') && selected?.id.startsWith('check:') ? selected.id.slice('check:'.length) : undefined
  const checkRun = target.latest?.review ? target.latest.run.id : undefined
  /** Why m can't record a result on the selected row, or undefined. */
  const uncheckable = !checkId ? 'select a manual check' : !checkRun ? 'no finished run with a report' : undefined
  const startCheck = () => checkId && checkRun && setMode({ name: 'result', run: checkRun, check: checkId })
  /** Why U can't undo a decision on the selected row, or undefined. */
  const unreopenable = tabName !== 'Findings' ? 'not a finding' : !finding ? 'select a finding' : !finding.decision ? 'no decision on it to undo' : undefined
  const startReopen = () => finding?.decision && setMode({ name: 'reopen', on: { run: finding.decision.run, findingId: finding.decision.findingId } })
  /** Why the preview can't open: no way to send from this source, or the review isn't of a PR. */
  const cannotSend = !source.preview || !source.send ? 'nothing can be sent from here' : undefined
  const notPr = target.pr > 0 ? undefined : `${target.subject} isn't a PR: there's nothing to post on`
  /** Why p can't post the selected finding, or undefined. */
  const unpostable = cannotSend ?? notPr ?? (tabName !== 'Findings' ? 'not a finding' : !finding ? 'select a finding' : !finding.decideOn ? 'no finished run still has it to post it from' : undefined)
  /** Why P can't post the review, or undefined. */
  const reviewUnpostable = cannotSend ?? notPr ?? (!target.latest ? 'no finished run to post yet' : undefined)
  const draftOf = finding?.detail?.draft ? DRAFT.exec(finding.detail.draft)?.[1] : undefined
  /** Why i can't file the selected finding's draft, or undefined. */
  const unfileable = cannotSend ?? (tabName !== 'Findings' ? 'not a finding' : !finding ? 'select a finding' : !draftOf ? 'it has no issue draft' : undefined)
  const openPreview = (request: SendRequest) => {
    if (!source.preview) return
    setBusy(true)
    setMessage({ text: request.kind === 'issue' ? 'preparing the issue, and asking GitHub for its label…' : 'preparing the comment…' })
    source.preview(request)
      .then((preview) => { setMessage(undefined); setMode({ name: 'preview', request, preview, top: 0 }) })
      .catch((error: unknown) => setMessage({ text: `refused: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }
  const startPost = () => finding?.decideOn && !unpostable && openPreview({ kind: 'post', run: finding.decideOn.run, findingIds: [finding.decideOn.findingId] })
  const startPostReview = () => target.latest && !reviewUnpostable && openPreview({ kind: 'post', run: target.latest.run.id, findingIds: [] })
  const startIssue = () => finding && draftOf && !unfileable && openPreview({ kind: 'issue', run: finding.lastRaised.id, draft: draftOf })
  const send = (request: SendRequest, token: string) => {
    if (!source.send) return
    setBusy(true)
    setMessage({ text: request.kind === 'issue' ? 'filing the issue…' : 'posting the comment…' })
    source.send(request, token)
      .then((lines) => { setMessage({ text: lines.join(' · '), tone: 'good' }); onReload() })
      .catch((error: unknown) => setMessage({ text: `not sent: ${(error as Error).message}`, tone: 'bad' }))
      .finally(() => setBusy(false))
  }

  /**
   * The run `a` and `A` hand to your agent: on Runs, the selected run; else a
   * delivered run still going (closeout is all that's left of it), else the
   * newest finished one.
   */
  const handRun = tabName === RUNS ? selected && target.runs.find((run) => run.id === selected.id)
    : commandRun?.deliveredAt ? commandRun : target.latest?.run
  /** Why a and A can't hand the review over, or undefined. */
  const unhandable = !source.agentPrompt ? 'there is no installation to point an agent at'
    : !handRun ? (tabName === RUNS ? 'select a run' : 'no finished or delivered run yet')
      : handRun.state !== 'finished' && !handRun.deliveredAt ? `run ${handRun.id} has no report yet` : undefined
  const promptOf = (withReport: boolean): string | undefined => {
    if (unhandable || !handRun || !source.agentPrompt) { setMessage({ text: `can't hand it to your agent: ${unhandable}`, tone: 'warn' }); return undefined }
    try {
      return source.agentPrompt(handRun.id, withReport)
    } catch (error) {
      setMessage({ text: `refused: ${(error as Error).message}`, tone: 'bad' })
      return undefined
    }
  }
  /** `a`: the prompt, to paste into Claude or Codex: a desktop app, a CLI or a web session. */
  const copyPrompt = (withReport = false) => {
    const text = promptOf(withReport)
    if (text === undefined || !handRun) return
    const result = copy(text, `reviewkit-${handRun.id}-prompt${withReport ? '-with-report' : ''}.txt`)
    setMessage({ text: result.program ? 'Copied. Paste it into Claude or Codex.' : `Copied via OSC 52. Paste it into Claude or Codex · also in ${result.file}`, tone: 'good' })
  }
  /** `A`: the agents on PATH; with two, ask which. */
  const startAgent = () => {
    if (unhandable || !handRun) return setMessage({ text: `can't hand it to your agent: ${unhandable}`, tone: 'warn' })
    const hosts = AGENTS.filter(({ host }) => onPath(host)).map(({ host }) => host)
    if (!hosts.length) return setMessage({ text: 'neither claude nor codex is on PATH: a copies the prompt to paste', tone: 'warn' })
    if (hosts.length === 1) return void openAgent(hosts[0], handRun.id)
    setMode({ name: 'agent', run: handRun.id, hosts })
  }
  const openAgent = async (host: Host, run: string) => {
    let prompt: string
    try {
      prompt = source.agentPrompt!(run)
    } catch (error) {
      return setMessage({ text: `refused: ${(error as Error).message}`, tone: 'bad' })
    }
    // The agent is the person's, in their own session: not this TUI's child, so nothing it records reads as the TUI's.
    const env = withoutSession(process.env)
    delete env.REVIEWKIT_ORIGIN
    // In the run's own checkout, which may be another worktree than the one this TUI opened.
    let cwd = source.root
    try { cwd = source.checkoutOf?.(run) ?? source.root } catch { cwd = source.root }
    let problem: string | undefined
    await suspendTerminal(() => { problem = launchAgent(host, prompt, cwd, env) })
    setMessage(problem ? { text: problem, tone: 'bad' } : { text: `back from ${AGENTS.find((one) => one.host === host)!.name}` })
    onReload()
  }

  useInput((input, key) => {
    setMessage(undefined)
    // KeyHelp takes the keys while it is open.
    if (mode.name === 'help') return
    if (mode.name === 'filter') {
      if (key.return) return setMode({ name: 'browse' })
      if (key.escape) { setFilter(''); return setMode({ name: 'browse' }) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); delete selectedIds.current[tabName]; setCursors((all) => ({ ...all, [tabName]: 0 })) }
      return
    }
    if (mode.name === 'kind') {
      if (key.escape) return setMode({ name: 'browse' })
      // ctrl-n and ctrl-d arrive as n and d with ctrl: not a choice.
      if (key.ctrl || key.meta) return
      const choice = KINDS.find((k, i) => input === k.key || input === String(i + 1))
      if (choice) setMode({ name: 'reason', on: mode.on, action: 'dismiss', kind: choice.kind, ask: choice.ask, text: '' })
      return
    }
    if (mode.name === 'result') {
      if (key.escape) return setMode({ name: 'browse' })
      if (key.ctrl || key.meta) return
      const choice = RESULTS.find((r, i) => input === r.key || input === String(i + 1))
      if (choice) setMode({ name: 'note', run: mode.run, check: mode.check, status: choice.status, ask: choice.ask, text: '' })
      return
    }
    if (mode.name === 'note') {
      if (key.escape) return setMode({ name: 'browse' })
      if (key.return) {
        setMode({ name: 'browse' })
        return recordCheck(mode.run, mode.check, mode.status, mode.text.trim() || undefined)
      }
      const next = edited(mode.text, input, key)
      if (next !== undefined) setMode({ ...mode, text: next })
      return
    }
    if (mode.name === 'preview') {
      if (key.escape || input === 'n' || input === 'q') { setMode({ name: 'browse' }); return setMessage({ text: 'nothing sent' }) }
      if (input === 'y' && !key.ctrl && !key.meta) {
        setMode({ name: 'browse' })
        return send(mode.request, mode.preview.token)
      }
      const page = Math.max(1, Math.floor(bodyHeight / 2))
      if (input === 'j' || key.downArrow) return setMode({ ...mode, top: mode.top + 1 })
      if (input === 'k' || key.upArrow) return setMode({ ...mode, top: Math.max(0, mode.top - 1) })
      if (key.pageDown || input === ' ') return setMode({ ...mode, top: mode.top + page })
      if (key.pageUp) return setMode({ ...mode, top: Math.max(0, mode.top - page) })
      if (input === 'g' || key.home) return setMode({ ...mode, top: 0 })
      return
    }
    if (mode.name === 'agent') {
      setMode({ name: 'browse' })
      if (key.ctrl || key.meta) return
      const picked = AGENTS.filter(({ host }) => mode.hosts.includes(host)).find(({ key: k }, i) => input === k || input === String(i + 1))
      return picked ? void openAgent(picked.host, mode.run) : setMessage({ text: 'no agent opened' })
    }
    if (mode.name === 'reopen') {
      setMode({ name: 'browse' })
      return input === 'y' && !key.ctrl && !key.meta ? decide(mode.on, 'reopen') : setMessage({ text: 'kept the decision' })
    }
    if (mode.name === 'reason') {
      if (key.escape) return setMode({ name: 'browse' })
      if (key.return) {
        setMode({ name: 'browse' })
        return decide(mode.on, mode.action, mode.text.trim() || undefined, mode.kind)
      }
      const next = edited(mode.text, input, key)
      if (next !== undefined) setMode({ ...mode, text: next })
      return
    }
    // A run command's confirmation takes the next key, before anything else.
    if (runCommands.handle(input, key)) return
    // Browsing.
    if (input === 'q') return exit()
    if (input === '?') return setMode({ name: 'help' })
    if (input === '/') return setMode({ name: 'filter' })
    if (input === 'r') return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'c') return copyOne()
    if (input === 'C') return copyAll()
    // tab moves between the list and the details pane. Left and right are the tabs.
    if (key.tab) return split ? setPane(pane === 'list' ? 'detail' : 'list') : undefined
    if (input === 'l' || key.rightArrow) return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow) return switchTo(tab - 1)
    if (input === ']') return switchTo(tab + 1)
    if (input === '[') return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= strip.length) return switchTo(Number(input) - 1)
    if (pane === 'detail') {
      if (input === 'j' || key.downArrow) return setDetailTop((t) => t + 1)
      if (input === 'k' || key.upArrow) return setDetailTop((t) => Math.max(0, t - 1))
    } else {
      if (input === 'j' || key.downArrow) return setCursor((c) => c + 1)
      if (input === 'k' || key.upArrow) return setCursor((c) => c - 1)
    }
    if (key.pageDown || (key.ctrl && input === 'd')) return setCursor((c) => c + Math.max(1, Math.floor(bodyHeight / 2)))
    if (key.pageUp || (key.ctrl && input === 'u')) return setCursor((c) => c - Math.max(1, Math.floor(bodyHeight / 2)))
    if (input === 'g' || key.home) return setCursor(() => 0)
    if (input === 'G' || key.end) return setCursor(() => items.length - 1)
    // On Runs, enter opens the selected run's stages.
    if ((key.return || input === ' ') && tabName === RUNS && pane === 'list') return selected ? onStages(selected.id) : undefined
    if (key.return || input === ' ') return split ? setPane(pane === 'list' ? 'detail' : 'list') : setExpanded((e) => !e)
    // esc undoes the nearest thing first: the filter, the detail pane's focus, an expanded row, then the report itself.
    if (key.escape) {
      if (filter) return setFilter('')
      if (pane === 'detail') return setPane('list')
      if (expanded && !split) return setExpanded(false)
      // Nothing left to undo: the sidebar, or back where you came from without one.
      return hasNav ? focusNav() : (onBack ?? onPick)()
    }
    if (input === 'e' || input === 'o') return void openEditor()
    if (input === 'd' && tabName === 'Findings') {
      if (undecidable) return setMessage({ text: `can't dismiss here: ${undecidable}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still recording the last decision' })
      return startDismiss()
    }
    if (input === 'm' && (tabName === 'Manual checks' || tabName === 'Hand-off')) {
      if (uncheckable) return setMessage({ text: `can't record a result here: ${uncheckable}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still recording the last result' })
      return startCheck()
    }
    // ctrl-p opens the command palette: it arrives as p with ctrl.
    if (key.ctrl || key.meta) return
    if (input === 'p' && tabName === 'Findings') {
      if (unpostable) return setMessage({ text: `can't post here: ${unpostable}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still busy with the last action' })
      return startPost()
    }
    if (input === 'P') {
      if (reviewUnpostable) return setMessage({ text: `can't post the review: ${reviewUnpostable}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still busy with the last action' })
      return startPostReview()
    }
    // f files the finding's issue draft (daily use, Dec 2026); marking it filed by hand is in the palette.
    if (input === 'f' && tabName === 'Findings') {
      if (unfileable) return setMessage({ text: `can't file an issue here: ${unfileable}${finding && !draftOf && !undecidable ? ' · filed it yourself? ctrl-p' : ''}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still busy with the last action' })
      return startIssue()
    }
    if (input === 'a') return copyPrompt()
    if (input === 'A') return startAgent()
    if (input === 'U' && tabName === 'Findings') {
      if (unreopenable) return setMessage({ text: `can't reopen here: ${unreopenable}`, tone: 'warn' })
      if (busy) return setMessage({ text: 'still recording the last decision' })
      return startReopen()
    }
  }, { isActive: active })

  const hide = [...(onSettings ? [] : ['s']), ...(runOf ? [] : ['x', 'F']), ...(runOf?.drive && source.drive ? [] : ['R'])]
  if (mode.name === 'help') return <KeyHelp screen="report" width={width} height={height} hide={hide} onClose={() => setMode({ name: 'browse' })} />

  const listRows: Row[] = rows.length ? rows : [{ key: 'empty', node: <Text color={MUTED}>{emptyText(tabName, target, filter)}</Text> }]
  const focus = !ranges.length ? ([0, 0] as const) : ranges[cursor]

  const detailInner = listInner
  // The fix is a row like the others, in green.
  const all = split && selected ? selected.details() : []
  const details = split && selected ? detailRows(selected.id, all, detailInner, 0) : []
  const detailShown: Row[] = details.length ? details : [{ key: 'none', node: <Text color={MUTED}>{selected ? 'Nothing more to show for this row.' : rows.length ? 'Select a row to see its details.' : ''}</Text> }]
  const detailRoom = Math.max(1, detailHeight - PANE_Y)
  const maxTop = Math.max(0, detailShown.length - detailRoom)
  const top = Math.min(detailTop, maxTop)
  // The pane is short: its title row says when there is more, and which way.
  const more = maxTop ? `${top ? '↑ ' : ''}${top < maxTop ? `↓ ${detailShown.length - detailRoom - top} more` : ''}`.trim() : ''

  const statusLeft = (() => {
    if (runCommands.prompt) return runCommands.prompt
    if (mode.name === 'filter') return <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse>{' '}</Text><Text color={MUTED}>  enter keep · esc clear</Text></Text>
    if (mode.name === 'preview') return <Text><Text bold>{mode.preview.kind === 'post' ? 'Post exactly this?' : 'File exactly this?'}</Text> y {mode.preview.kind === 'post' ? 'post' : 'file'}<Text color={MUTED}> · ↑/↓ scroll · esc cancel</Text></Text>
    if (mode.name === 'agent') return <Text><Text bold>Open run {mode.run} in:</Text> {AGENTS.filter(({ host }) => mode.hosts.includes(host)).map(({ key: k, name }) => `${k} ${name}`).join(' · ')}<Text color={MUTED}> · any other key cancels</Text></Text>
    if (mode.name === 'reopen') return <Text><Text bold>Reopen it?</Text> Undoes your decision in run {mode.on.run}<Text color={MUTED}> · y reopen · any key keeps it</Text></Text>
    // A decision's steps are a dialog (decisionDialog): the status bar keeps only its keys.
    if (mode.name === 'result' || mode.name === 'kind') return <Text><Text bold>Choose:</Text> {(mode.name === 'kind' ? KINDS : RESULTS).map((c) => c.key).join(', ')}<Text color={MUTED}> · esc cancel</Text></Text>
    if (mode.name === 'note' || mode.name === 'reason') return <Text><Text bold>Typing</Text><Text color={MUTED}> · enter save · esc cancel</Text></Text>
    return undefined
  })()

  const review = target.latest?.review
  const verdict = review && verdictOf(review)
  const { node: headerRight, width: headerRightWidth } = verdictBadges(review, width)
  const crumb = targetCrumb(target)

  const commands: Command[] = [
    ...(tabName === 'Findings' ? [
      { id: 'copy-one', label: 'Copy this finding as Markdown', key: 'c', ...(finding ? {} : { reason: 'select a finding' }), run: copyOne },
      { id: 'copy-all', label: 'Copy all findings as Markdown', key: 'C', run: copyAll },
      { id: 'file', label: 'Mark as filed elsewhere', ...(undecidable ? { reason: undecidable } : {}), run: startFile },
      { id: 'dismiss', label: 'Dismiss this finding', key: 'd', ...(undecidable ? { reason: undecidable } : {}), run: startDismiss },
      { id: 'reopen', label: 'Reopen this finding: undo your decision', key: 'U', ...(unreopenable ? { reason: unreopenable } : {}), run: startReopen },
      { id: 'post', label: 'Post this finding on the PR', key: 'p', ...(unpostable ? { reason: unpostable } : {}), run: startPost },
      { id: 'issue', label: 'File this finding\'s issue draft on GitHub', key: 'f', ...(unfileable ? { reason: unfileable } : {}), run: startIssue },
    ] : [
      { id: 'copy-one', label: tabName === RUNS ? 'Copy this run' : 'Copy this row as Markdown', key: 'c', ...(selected ? {} : { reason: 'select a row' }), run: copyOne },
      { id: 'copy-all', label: `Copy the ${tabName.toLowerCase()} as Markdown`, key: 'C', ...(rows.length ? {} : { reason: 'nothing on this tab' }), run: copyAll },
      ...(tabName === 'Manual checks' || tabName === 'Hand-off' ? [{ id: 'check', label: 'Record this check\'s result', key: 'm', ...(uncheckable ? { reason: uncheckable } : {}), run: startCheck }] : []),
      ...(tabName === RUNS ? [{ id: 'stages', label: selected ? `Show the stages of run ${selected.id}` : 'Show the stages of the selected run', key: 'enter', ...(selected ? {} : { reason: 'select a run' }), run: () => selected && onStages(selected.id) }] : []),
    ]),
    { id: 'post-review', label: 'Post the review on the PR', key: 'P', ...(reviewUnpostable ? { reason: reviewUnpostable } : {}), run: startPostReview },
    { id: 'agent-prompt', label: 'Copy the prompt for your agent (Claude or Codex)', key: 'a', ...(unhandable ? { reason: unhandable } : {}), run: () => copyPrompt() },
    { id: 'agent-prompt-report', label: 'Copy the prompt with the report (for a session without reviewkit)', ...(unhandable ? { reason: unhandable } : {}), run: () => copyPrompt(true) },
    { id: 'agent-open', label: 'Open Claude Code or Codex here with the prompt', key: 'A', ...(unhandable ? { reason: unhandable } : {}), run: startAgent },
    ...runCommands.commands,
    { id: 'filter', label: 'Filter the rows', key: '/', run: () => setMode({ name: 'filter' }) },
    { id: 'editor', label: 'Open path:line in the editor', key: 'e', ...(selected?.location ? {} : { reason: 'no path:line here' }), run: () => void openEditor() },
  ]

  // The verdict's own line, the first thing in the list pane, so it reads before the findings.
  // Wrapped, not cut: the verdict in its colour, then the counts and the risk under it in the muted tone.
  // Only where the header has no room for it: otherwise the verdict is said once, there, and the sections count the rest.
  const verdictRow: Row[] = verdict && !headerRight && tabName !== RUNS ? [
    ...wrapParts(verdict.text.split(' · '), Math.max(10, listInner - 2)).map((text, i): Row => ({
      key: `verdict:${i}`,
      node: i === 0
        ? <Text><Text bold color={TONE[verdict.tone]}>{verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'} {text.split(' · ')[0]}</Text><Text color={MUTED}>{text.includes(' · ') ? ` · ${text.split(' · ').slice(1).join(' · ')}` : ''}</Text></Text>
        : <Text color={MUTED}>{'  '}{text}</Text>,
    })),
    { key: 'verdict-gap', node: <Text> </Text> },
  ] : []
  // What the finished run still asks of you (#158): it doesn't keep the run open, so it is said here, where you act on it.
  const tasks = target.latest?.tasks
  const tasksRow: Row[] = tasks && tabName !== RUNS ? [
    ...wrap(`waiting for you: ${tasks}`, Math.max(10, listInner - 2)).map((text, i): Row => ({
      key: `tasks:${i}`,
      node: i === 0 ? <Text color={TONE.warn}>! {text}</Text> : <Text color={TONE.warn}>{'  '}{text}</Text>,
    })),
    { key: 'tasks-gap', node: <Text> </Text> },
  ] : []
  const allRows = [...verdictRow, ...tasksRow, ...listRows]
  const shift = verdictRow.length + tasksRow.length
  const listFocus: readonly [number, number] = [focus[0] === 0 ? 0 : focus[0] + shift, focus[1] + shift]

  // The preview: where it goes and what it records, then the exact text, every character kept.
  // Every row wrapped to the pane, where it goes included: nothing that is sent, or says where, is cut off.
  const wrapped = (key: string, text: string, color?: string, bold?: string): Row[] => hardWrap(text, listInner).map((line, i): Row => ({
    key: `${key}:${i}`,
    node: i === 0 && bold ? <Text color={color}><Text bold>{bold}</Text>{line.slice(bold.length)}</Text> : <Text color={color}>{line || ' '}</Text>,
  }))
  const previewRows: Row[] = mode.name !== 'preview' ? [] : [
    ...wrapped('where', previewTitle(mode.preview), undefined, previewTitle(mode.preview).startsWith('Post') ? 'Post' : 'File'),
    ...(mode.preview.kind === 'issue' ? [
      ...wrapped('title', `Title: ${mode.preview.title}`, undefined, 'Title:'),
      ...wrapped('label', mode.preview.label ? `Label: ${mode.preview.label}` : 'No label: the repository has no found-in-review label, and none is created', MUTED),
    ] : []),
    ...(mode.preview.files.length ? wrapped('files', `Records ${mode.preview.files.join(', ')} as filed`, MUTED) : []),
    { key: 'begin', node: <Text color={MUTED}>{beginMarker(mode.preview.token)}</Text> },
    ...hardWrap(mode.preview.body.replace(/\n$/, ''), listInner).map((line, i): Row => ({ key: `body:${i}`, node: <Text>{line || ' '}</Text> })),
    { key: 'end', node: <Text color={MUTED}>{endMarker(mode.preview.token)}</Text> },
  ]
  const previewRoom = Math.max(1, body.height - PANE_Y)
  const previewMax = Math.max(0, previewRows.length - previewRoom)
  const previewTop = mode.name === 'preview' ? Math.min(mode.top, previewMax) : 0
  const previewMore = previewMax ? `${previewTop ? '↑ ' : ''}${previewTop < previewMax ? `↓ ${previewRows.length - previewRoom - previewTop} more` : ''}`.trim() : ''

  /**
   * Dismissing a finding, marking it filed, or recording a manual check's
   * result: a dialog under the list, with what it acts on, the choices or the
   * question, and the text typed so far (daily use, Dec 2026).
   */
  const decision = (() => {
    const about = finding ? mergedTitle(finding) : undefined
    const choices = (list: readonly { key: string; means: string }[], names: string[]) => list.map((c, i): Row => ({
      key: `choice:${c.key}`,
      node: <Text>{'  '}<Text bold color={ACCENT}>{c.key}</Text>{'  '}<Text bold>{names[i].padEnd(14)}</Text><Text color={MUTED}>{c.means}</Text></Text>,
    }))
    const field = (ask: string, text: string): Row[] => {
      const lines = hardWrap(text, Math.max(10, listInner - 6))
      return [
        { key: 'ask', node: <Text bold>{ask}</Text> },
        ...lines.map((line, i): Row => ({ key: `text:${i}`, node: <Text><Text color={ACCENT}>{i ? '  ' : '› '}</Text>{line}{i === lines.length - 1 ? <Text inverse>{' '}</Text> : null}</Text> })),
      ]
    }
    const on = (text?: string): Row[] => text ? [...wrap(text, Math.max(10, listInner - 4)).map((line, i): Row => ({ key: `on:${i}`, node: <Text color={MUTED}>{line}</Text> })), { key: 'gap', node: <Text> </Text> }] : []
    if (mode.name === 'kind') return { title: 'Dismiss this finding', rows: [...on(about), { key: 'why', node: <Text bold>Why dismiss it?</Text> }, ...choices(KINDS, KINDS.map((k) => k.kind))], hint: 'press a letter · esc cancel' }
    if (mode.name === 'reason') {
      return {
        title: mode.action === 'file' ? 'Mark this finding filed' : `Dismiss this finding as ${mode.kind}`,
        rows: [...on(about), ...field(mode.ask, mode.text)],
        hint: 'enter save · esc cancel',
      }
    }
    if (mode.name === 'result') return { title: `Record ${mode.check}'s result`, rows: [...on(selected?.title), { key: 'how', node: <Text bold>How did it go?</Text> }, ...choices(RESULTS, RESULTS.map((r) => r.status))], hint: 'press a letter · esc cancel' }
    if (mode.name === 'note') return { title: `${mode.check}: ${mode.status}`, rows: [...on(selected?.title), ...field(mode.ask, mode.text)], hint: 'enter save · esc cancel' }
    return undefined
  })()
  // Its rows, its hint, and the box around them (BoxedPane: a title row and a bottom border).
  const dialogHeight = decision ? Math.min(Math.max(3, body.height - 4), decision.rows.length + 4) : 0

  return (
    <Shell
      width={width}
      height={height}
      crumb={crumb}
      headerRight={headerRight}
      headerRightWidth={headerRightWidth}
      mode={runCommands.mode ?? (runCommands.asking || mode.name === 'reopen' || mode.name === 'preview' || mode.name === 'agent' ? 'CONFIRM' : mode.name === 'filter' ? 'FILTER' : mode.name === 'kind' || mode.name === 'reason' || mode.name === 'result' || mode.name === 'note' ? 'DECIDE' : 'BROWSE')}
      keys={tabName === 'Findings' ? HELP.findings : tabName === RUNS ? HELP.runs : HELP.other}
      hide={hide}
      statusLeft={statusLeft}
      statusRight={items.length ? `${cursor + 1}/${items.length}` : undefined}
      toast={message}
      commands={commands}
      typing={mode.name !== 'browse' || runCommands.asking}
    >
      {runCommands.panel && mode.name === 'browse' ? runCommands.panel(body.width, body.height) : mode.name === 'preview' ? (
        <Pane title={mode.preview.kind === 'post' ? 'Post exactly this' : 'File exactly this'} right={previewMore || undefined} width={body.width} height={body.height} focused={active}>
          <Viewport rows={previewRows.slice(previewTop)} focus={[0, 0]} height={Math.min(previewRoom, Math.max(1, previewRows.length - previewTop))} width={listInner} />
        </Pane>
      ) : <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane tabs={strip} active={tab} right={filter ? `/${filter}` : undefined} width={body.width} height={decision ? body.height - dialogHeight : listHeight} focused={active && pane === 'list' && !decision}>
          <Viewport rows={allRows} focus={listFocus} height={decision ? Math.max(1, body.height - dialogHeight - PANE_Y) : bodyHeight} width={listInner} />
        </Pane>
        {decision ? (
          <Box paddingX={1} flexShrink={0}>
            <Pane boxed title={decision.title} width={body.width - 2} height={dialogHeight} focused={active}>
              <Viewport rows={[...decision.rows, { key: 'hint-gap', node: <Text> </Text> }, { key: 'hint', node: <Text color={MUTED}>{decision.hint}</Text> }]} focus={[0, 0]} height={Math.max(1, dialogHeight - 2)} width={body.width - 6} />
            </Pane>
          </Box>
        ) : split ? (
          <Pane title={finding ? mergedTitle(finding) : tabName === RUNS && selected ? `Run ${selected.id}` : 'Details'} right={more || undefined} width={body.width} height={detailHeight} focused={active && pane === 'detail'}>
            <Viewport rows={detailShown.slice(top)} focus={[0, 0]} height={Math.min(detailRoom, Math.max(1, detailShown.length - top))} width={detailInner} />
          </Pane>
        ) : null}
      </Box>}
    </Shell>
  )
}

/** `parts` joined with ` · `, wrapped between parts (a part longer than a line is word-wrapped), so no line starts with a separator. */
function wrapParts(parts: string[], width: number): string[] {
  const lines: string[] = []
  for (const part of parts) {
    const last = lines.length - 1
    if (last >= 0 && lines[last].length + 3 + part.length <= width) lines[last] += ` · ${part}`
    else lines.push(...wrap(part, width))
  }
  return lines
}

/** The verdict and the risk as badges, for the header of every tab of a finished review. */
export function verdictBadges(review: Review | undefined, width: number): { node?: ReactNode; width: number } {
  const verdict = review && verdictOf(review)
  if (!verdict || !review || width < 70) return { width: 0 }
  const word = verdict.text.split(' · ')[0]
  const mark = verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'
  // A report that states its own outcome (a QA run's) has no findings, so its risk would always read L: leave it out.
  if (layoutOf(review) === 'cases') return { node: <Text><Badge tone={verdict.tone} bold>{mark} {word}</Badge></Text>, width: badgeWidth(`x ${word}`) }
  return {
    node: <Text><Badge tone={verdict.tone} bold>{mark} {word}</Badge> <Badge tone={riskTone(review.verdict.risk)}>risk {review.verdict.risk}</Badge></Text>,
    width: badgeWidth(`x ${word}`) + 1 + badgeWidth(`risk ${review.verdict.risk}`),
  }
}

/** Where a target's review is, for the header of every one of its tabs: its subject, its runs when more than one, and the newest finished run's level and title. */
export function targetCrumb(target: OpenedTarget): string {
  const review = target.latest?.review
  const subject = review ? subjectText(review) : shortRun(target.subject)
  const newest = target.latest?.run ?? target.runs.at(-1)
  const level = review?.level ?? (newest && runLevelText(newest))
  const runs = target.runs.length > 1 ? ` · ${target.runs.length} runs` : ''
  return `review  ›  ${subject}${runs}${level ? ` · ${level}` : ''}${review?.title ? ` · ${review.title}` : ''}`
}
