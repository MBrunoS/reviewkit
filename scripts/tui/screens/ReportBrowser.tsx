/**
 * The report browser (#124): the verdict first, then the findings, the
 * reading guide and, for a QA run, the hand-off, as tabs over the list. Tall
 * enough, the selected row's details sit in a pane under the list; shorter,
 * enter expands it in place. `f` and `d` record the reviewer's decision through the same function
 * as `finding file|dismiss`; `c` copies the selected row as Markdown, and `C` the whole tab.
 */
import { useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { checkoutFile, openInEditor } from '../editor'
import { copiedMessage } from '../clipboard'
import { findingMarkdown, findingsMarkdown, layoutOf, orderedFindings, safeText, subjectText, titleOf, verdictOf, wrap, type Review } from '../model'
import type { OpenedRun, ReviewSource } from '../source'
import { ACCENT, C, MUTED, riskTone, TONE } from '../theme'
import { detailRows, itemMarkdown, layout, sectionsMarkdown, type Section } from '../components/List'
import { findingSections, guideSections, handoffSections } from '../components/tabs'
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
 * `c` and `C` run no command: they copy, and are listed in LOCAL_ACTIONS.
 */
export const ACTIONS = [
  { key: 'f', command: 'finding file', does: 'record that you filed the finding, and where' },
  { key: 'd', command: 'finding dismiss', does: 'dismiss it: contradicted, decided or not worth it' },
  { key: 'r', command: 'status', does: 'history: pick another run, finished or still going' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
] as const

/** What the report browser does without a command: copying to the clipboard. */
export const LOCAL_ACTIONS = [
  { key: 'c', does: 'copy the selected row as Markdown' },
  { key: 'C', does: 'copy the whole tab as Markdown' },
] as const

const KINDS = [
  { key: 'c', kind: 'contradicted', ask: 'Where the code handles it, as path:line (required)' },
  { key: 'd', kind: 'decided', ask: 'Where it was decided: a link or a short note (required)' },
  { key: 'n', kind: 'not-worth-it', ask: 'Why (optional)' },
] as const

type Mode =
  | { name: 'browse' }
  | { name: 'help' }
  | { name: 'filter' }
  | { name: 'kind'; findingId: string }
  | { name: 'reason'; findingId: string; action: 'file' | 'dismiss'; kind?: string; ask: string; text: string }

/** The body's rows from which the selected row's details get a pane under the list. */
export const DETAIL_FROM = 22

/** The report's tabs, before the review screen's Stages. */
export function tabsOf(review: Review | undefined): string[] {
  if (!review) return ['Report']
  if (layoutOf(review) === 'cases') return ['Hand-off', 'Reading guide']
  return ['Findings', 'Reading guide', ...(review.manualChecks?.length ? ['Manual checks'] : [])]
}

export function countOf(tab: string, review: Review | undefined): number | undefined {
  if (!review) return undefined
  if (tab === 'Findings') return review.findings.length
  if (tab === 'Reading guide') return review.readingGuide?.length ?? 0
  return (review.testing?.cases.length ?? 0) + (review.manualChecks?.length ?? 0)
}

function sectionsOf(tab: string, opened: OpenedRun, width: number): Section[] {
  const review = opened.review!
  if (tab === 'Findings') return findingSections(review, opened.marks, width)
  if (tab === 'Reading guide') return guideSections(review)
  return handoffSections(review)
}

function emptyText(tab: string, opened: OpenedRun, filter: string): string {
  if (!opened.review) return `Run ${opened.run.id} kept only its Markdown report: \`reviewkit report ${opened.run.id} --show\` prints it.`
  if (filter) return `Nothing matches /${filter}. Esc clears the filter.`
  if (tab === 'Findings') return 'No findings: nothing to file or dismiss.'
  if (tab === 'Reading guide') return 'No reading guide for this run.'
  return 'No cases or checks to hand off.'
}

/** What the review screen keeps of the report while another tab is open: each tab's cursor, by its name. */
export interface ReportMemory { cursors: Record<string, number> }

export function ReportBrowser({ opened, source, width, height, onPick, onBack, onReload, onSettings, strip, tab: shownTab, onTab, memory }: {
  opened: OpenedRun
  /** The review screen's whole tab strip (the report's tabs, then Stages); the report's own tabs without it. */
  strip?: Tab[]
  /** The open tab, an index into `strip`, and how to open another: the review screen decides. */
  tab?: number
  onTab?: (index: number) => void
  memory?: ReportMemory
  source: ReviewSource
  width: number
  height: number
  /** History. */
  onPick: () => void
  /** esc with nothing left to undo: the screen this one was opened from, else history. */
  onBack?: () => void
  onReload: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit, suspendTerminal } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const tabs = tabsOf(opened.review)
  const [ownTab, setTab] = useState(0)
  const tab = shownTab ?? ownTab
  const allTabs: Tab[] = strip ?? tabs.map((t) => ({ label: t, count: countOf(t, opened.review) }))
  const [cursors, setShownCursors] = useState<number[]>(() => tabs.map((t) => memory?.cursors[t] ?? 0))
  const setCursors = (next: (all: number[]) => number[]) => setShownCursors((all) => {
    const now = next(all)
    if (memory) tabs.forEach((t, i) => { memory.cursors[t] = now[i] })
    return now
  })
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
  const tabName = tabs[tab]
  const sections = opened.review ? sectionsOf(tabName, opened, listInner) : []
  const inline = expanded && !split
  let built = layout(sections, { cursor: cursors[tab], expanded: inline, width: listInner, filter, selectedBg: pane === 'list' ? C.selectedBg : undefined, foldable: !split })
  // The filter may have left fewer items than the cursor's index: select the last.
  const cursor = Math.min(cursors[tab], Math.max(0, built.items.length - 1))
  if (cursor !== cursors[tab]) built = layout(sections, { cursor, expanded: inline, width: listInner, filter, selectedBg: pane === 'list' ? C.selectedBg : undefined, foldable: !split })
  const { rows, items, ranges } = built
  const selected = items[cursor]
  const setCursor = (next: (current: number) => number) => {
    setDetailTop(0)
    setCursors((all) => all.map((c, i) => (i === tab ? Math.max(0, Math.min(next(Math.min(c, items.length - 1)), items.length - 1)) : c)))
  }
  const switchTo = (next: number) => {
    const to = (next + allTabs.length) % allTabs.length
    setDetailTop(0)
    return onTab ? onTab(to) : setTab(to)
  }

  const decide = (findingId: string, action: 'file' | 'dismiss', reason?: string, kind?: string) => {
    setBusy(true)
    source.decide(opened.run.id, [findingId], action, reason, kind)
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
  /** The file a tab's rows are saved as when no clipboard program took them: `reading-guide`. */
  const slug = tabName.toLowerCase().replace(/[^a-z]+/g, '-')
  /** `c`: the selected row, a finding on Findings, a file, a case or a check on the others. */
  const copyOne = () => {
    if (tabName === 'Findings') {
      const finding = opened.review?.findings.find((f) => f.findingId === selected?.id)
      if (!finding) return setMessage({ text: 'Nothing to copy here: select a finding first.' })
      return copied(finding.title ?? finding.rule, findingMarkdown(finding, opened.marks.get(finding.findingId)), `reviewkit-${opened.run.id}-${finding.findingId}.md`)
    }
    if (!selected) return setMessage({ text: 'Nothing to copy here: select a row first.' })
    copied(selected.title, itemMarkdown(selected), `reviewkit-${opened.run.id}-${slug}-row.md`)
  }
  /** `C`: everything on the tab, every finding on Findings. */
  const copyAll = () => {
    if (!opened.review) return setMessage({ text: 'This run kept only its Markdown report: nothing to copy here.' })
    if (tabName === 'Findings') {
      const n = orderedFindings(opened.review).length
      return copied(`${n} finding${n === 1 ? '' : 's'}`, findingsMarkdown(opened.review, opened.marks), `reviewkit-${opened.run.id}-findings.md`)
    }
    copied(`the ${tabName.toLowerCase()}`, sectionsMarkdown(`${tabName}: ${subjectText(opened.review)}`, sectionsOf(tabName, opened, listInner)), `reviewkit-${opened.run.id}-${slug}.md`)
  }
  const startFile = () => setMode({ name: 'reason', findingId: selected!.id, action: 'file', ask: 'Where you filed it: a link or a short note (optional)', text: '' })
  const onFinding = tabName === 'Findings' && Boolean(selected)

  useInput((input, key) => {
    setMessage(undefined)
    // KeyHelp takes the keys while it is open.
    if (mode.name === 'help') return
    if (mode.name === 'filter') {
      if (key.return) return setMode({ name: 'browse' })
      if (key.escape) { setFilter(''); return setMode({ name: 'browse' }) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursors((all) => all.map((c, i) => (i === tab ? 0 : c))) }
      return
    }
    if (mode.name === 'kind') {
      if (key.escape) return setMode({ name: 'browse' })
      const choice = KINDS.find((k, i) => input === k.key || input === String(i + 1))
      if (choice) setMode({ name: 'reason', findingId: mode.findingId, action: 'dismiss', kind: choice.kind, ask: choice.ask, text: '' })
      return
    }
    if (mode.name === 'reason') {
      if (key.escape) return setMode({ name: 'browse' })
      if (key.return) {
        setMode({ name: 'browse' })
        return decide(mode.findingId, mode.action, mode.text.trim() || undefined, mode.kind)
      }
      const next = edited(mode.text, input, key)
      if (next !== undefined) setMode({ ...mode, text: next })
      return
    }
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
    if (/^[1-9]$/.test(input) && Number(input) <= allTabs.length) return switchTo(Number(input) - 1)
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
    if ((input === 'f' || input === 'd') && onFinding) {
      if (busy) return setMessage({ text: 'still recording the last decision' })
      if (input === 'f') return startFile()
      return setMode({ name: 'kind', findingId: selected!.id })
    }
  }, { isActive: active })

  const hide = onSettings ? [] : ['s']
  if (mode.name === 'help') return <KeyHelp screen="report" width={width} height={height} hide={hide} onClose={() => setMode({ name: 'browse' })} />

  const listRows: Row[] = rows.length ? rows : [{ key: 'empty', node: <Text color={MUTED}>{emptyText(tabName, opened, filter)}</Text> }]
  const focus = !ranges.length ? ([0, 0] as const) : ranges[cursor]

  const detailInner = listInner
  // The fix is a row like the others, in green.
  const all = split && selected ? selected.details() : []
  const details = split && selected ? detailRows(selected.id, all, detailInner, 0) : []
  const detailShown: Row[] = details.length ? details : [{ key: 'none', node: <Text color={MUTED}>{rows.length ? 'Select a row to see its details.' : ''}</Text> }]
  const detailRoom = Math.max(1, detailHeight - PANE_Y)
  const maxTop = Math.max(0, detailShown.length - detailRoom)
  const top = Math.min(detailTop, maxTop)
  // The pane is short: its title row says when there is more, and which way.
  const more = maxTop ? `${top ? '↑ ' : ''}${top < maxTop ? `↓ ${detailShown.length - detailRoom - top} more` : ''}`.trim() : ''

  const statusLeft = (() => {
    if (mode.name === 'filter') return <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse>{' '}</Text><Text color={MUTED}>  enter keep · esc clear</Text></Text>
    if (mode.name === 'kind') return <Text><Text bold>Dismiss as:</Text> {KINDS.map((k) => `${k.key} ${k.kind}`).join(' · ')}<Text color={MUTED}> · esc cancel</Text></Text>
    if (mode.name === 'reason') return <Text><Text bold>{mode.ask}:</Text> {mode.text}<Text inverse>{' '}</Text></Text>
    return undefined
  })()

  const review = opened.review
  const verdict = review && verdictOf(review)
  const verdictWord = verdict ? verdict.text.split(' · ')[0].toLowerCase() : ''
  const { node: headerRight, width: headerRightWidth } = verdictBadges(review, width)
  const crumb = reviewCrumb(opened)

  const commands: Command[] = [
    ...(tabName === 'Findings' ? [
      { id: 'copy-one', label: 'Copy this finding as Markdown', key: 'c', ...(onFinding ? {} : { reason: 'select a finding' }), run: copyOne },
      { id: 'copy-all', label: 'Copy all findings as Markdown', key: 'C', ...(review ? {} : { reason: 'no review.json' }), run: copyAll },
    ] : [
      { id: 'copy-one', label: 'Copy this row as Markdown', key: 'c', ...(selected ? {} : { reason: 'select a row' }), run: copyOne },
      { id: 'copy-all', label: `Copy the ${tabName.toLowerCase()} as Markdown`, key: 'C', ...(review ? {} : { reason: 'no review.json' }), run: copyAll },
    ]),
    { id: 'file', label: 'File this finding', key: 'f', ...(onFinding ? {} : { reason: 'select a finding' }), run: startFile },
    { id: 'dismiss', label: 'Dismiss this finding', key: 'd', ...(onFinding ? {} : { reason: 'select a finding' }), run: () => setMode({ name: 'kind', findingId: selected!.id }) },
    { id: 'filter', label: 'Filter the rows', key: '/', run: () => setMode({ name: 'filter' }) },
    { id: 'editor', label: 'Open path:line in the editor', key: 'e', ...(selected?.location ? {} : { reason: 'no path:line here' }), run: () => void openEditor() },
  ]

  // The verdict's own line, the first thing in the list pane, so it reads before the findings.
  // Wrapped, not cut: the verdict in its colour, then the counts and the risk under it in the muted tone.
  // Only where the header has no room for it: otherwise the verdict is said once, there, and the sections count the rest.
  const verdictRow: Row[] = verdict && !headerRight ? [
    ...wrapParts(verdict.text.split(' · '), Math.max(10, listInner - 2)).map((text, i): Row => ({
      key: `verdict:${i}`,
      node: i === 0
        ? <Text><Text bold color={TONE[verdict.tone]}>{verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'} {text.split(' · ')[0]}</Text><Text color={MUTED}>{text.includes(' · ') ? ` · ${text.split(' · ').slice(1).join(' · ')}` : ''}</Text></Text>
        : <Text color={MUTED}>{'  '}{text}</Text>,
    })),
    { key: 'verdict-gap', node: <Text> </Text> },
  ] : []
  const allRows = [...verdictRow, ...listRows]
  const shift = verdictRow.length
  const listFocus: readonly [number, number] = [focus[0] === 0 ? 0 : focus[0] + shift, focus[1] + shift]

  return (
    <Shell
      width={width}
      height={height}
      crumb={crumb}
      headerRight={headerRight}
      headerRightWidth={headerRightWidth}
      mode={mode.name === 'filter' ? 'FILTER' : mode.name === 'kind' || mode.name === 'reason' ? 'DECIDE' : 'BROWSE'}
      keys={tabName === 'Findings' ? HELP.findings : HELP.other}
      hide={hide}
      statusLeft={statusLeft}
      statusRight={items.length ? `${cursor + 1}/${items.length}` : undefined}
      toast={message}
      commands={commands}
      typing={mode.name !== 'browse'}
    >
      <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane tabs={allTabs} active={tab} right={filter ? `/${filter}` : undefined} width={body.width} height={listHeight} focused={active && pane === 'list'}>
          <Viewport rows={allRows} focus={listFocus} height={bodyHeight} width={listInner} />
        </Pane>
        {split ? (
          <Pane title={selected && tabName === 'Findings' ? (titleOfId(review, selected.id) ?? 'Details') : 'Details'} right={more || undefined} width={body.width} height={detailHeight} focused={active && pane === 'detail'}>
            <Viewport rows={detailShown.slice(top)} focus={[0, 0]} height={Math.min(detailRoom, Math.max(1, detailShown.length - top))} width={detailInner} />
          </Pane>
        ) : null}
      </Box>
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

/** The title of the finding `id`, as its row names it. */
const titleOfId = (review: Review | undefined, id: string): string | undefined => {
  const finding = review?.findings.find((f) => f.findingId === id)
  return finding && titleOf(finding)
}

/** The verdict and the risk as badges, for the header of every tab of a finished review. */
export function verdictBadges(review: Review | undefined, width: number): { node?: ReactNode; width: number } {
  const verdict = review && verdictOf(review)
  if (!verdict || !review || width < 70) return { width: 0 }
  const word = verdict.text.split(' · ')[0]
  return {
    node: <Text><Badge tone={verdict.tone} bold>{verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'} {word}</Badge> <Badge tone={riskTone(review.verdict.risk)}>risk {review.verdict.risk}</Badge></Text>,
    width: badgeWidth(`x ${word}`) + 1 + badgeWidth(`risk ${review.verdict.risk}`),
  }
}

/** Where a finished review is, for the header of every one of its tabs. */
export const reviewCrumb = (opened: OpenedRun): string =>
  `review  ›  ${opened.review ? subjectText(opened.review) : opened.run.subject} · ${opened.review?.level ?? opened.run.level}${opened.review?.title ? ` · ${opened.review.title}` : ''}`
