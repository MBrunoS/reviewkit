/**
 * The report browser (#124): the verdict first, then the findings, the
 * reading guide and, for a QA run, the hand-off. Wide enough, the selected
 * row's details sit in a pane beside the list; narrower, enter expands it in
 * place. `f` and `d` record the reviewer's decision through the same function
 * as `finding file|dismiss`; `y` and `Y` copy findings as Markdown.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { checkoutFile, openInEditor } from '../editor'
import { copyText, type Copied } from '../clipboard'
import { findingMarkdown, findingsMarkdown, layoutOf, orderedFindings, safeText, subjectText, verdictOf, type Review } from '../model'
import type { OpenedRun, ReviewSource } from '../source'
import { ACCENT, C, MUTED, riskTone, TONE } from '../theme'
import { detailRows, layout, type Section } from '../components/List'
import { findingSections, guideSections, handoffSections } from '../components/tabs'
import { Viewport, type Row } from '../components/Viewport'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, badgeWidth, Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import type { Command } from '../components/Palette'

export { edited } from '../components/input'
import { edited } from '../components/input'

/**
 * What the reviewer can do from here, by the command it runs. Only commands a
 * person types (`audience: 'user'` in cli.ts) may appear; a test checks it.
 * `y` and `Y` run no command: they copy, and are listed in LOCAL_ACTIONS.
 */
export const ACTIONS = [
  { key: 'f', command: 'finding file', does: 'record that you filed the finding, and where' },
  { key: 'd', command: 'finding dismiss', does: 'dismiss it: contradicted, decided or not worth it' },
  { key: 'r', command: 'status', does: 'history: pick another run, finished or still going' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
] as const

/** What the report browser does without a command: copying to the clipboard. */
export const LOCAL_ACTIONS = [
  { key: 'y', does: 'copy the selected finding as Markdown' },
  { key: 'Y', does: 'copy every finding as Markdown' },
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

/** The body is wide enough for the list and the selected row's details side by side. */
export const DETAIL_FROM = 100

function tabsOf(review: Review | undefined): string[] {
  if (!review) return ['Report']
  if (layoutOf(review) === 'cases') return ['Hand-off', 'Reading guide']
  return ['Findings', 'Reading guide', ...(review.manualChecks?.length ? ['Manual checks'] : [])]
}

function countOf(tab: string, review: Review | undefined): number | undefined {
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

export function ReportBrowser({ opened, source, width, height, onPick, onBack, onReload, onSettings, copy = copyText }: {
  opened: OpenedRun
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
  /** The clipboard (clipboard.ts); tests give their own. */
  copy?: (text: string, name: string) => Copied
}) {
  const { exit, suspendTerminal } = useApp()
  const { active, focusNav, hasNav } = useShell()
  const tabs = tabsOf(opened.review)
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<number[]>(() => tabs.map(() => 0))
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
  const split = body.width >= DETAIL_FROM
  const listWidth = split ? Math.floor(body.width * 0.46) : body.width
  const detailWidth = body.width - listWidth
  const listInner = listWidth - PANE_X
  const bodyHeight = Math.max(1, body.height - PANE_Y)
  const tabName = tabs[tab]
  const sections = opened.review ? sectionsOf(tabName, opened, listInner) : []
  const inline = expanded && !split
  let built = layout(sections, { cursor: cursors[tab], expanded: inline, width: listInner, filter, selectedBg: pane === 'list' ? C.selectedBg : undefined })
  // The filter may have left fewer items than the cursor's index: select the last.
  const cursor = Math.min(cursors[tab], Math.max(0, built.items.length - 1))
  if (cursor !== cursors[tab]) built = layout(sections, { cursor, expanded: inline, width: listInner, filter, selectedBg: pane === 'list' ? C.selectedBg : undefined })
  const { rows, items, ranges } = built
  const selected = items[cursor]
  const setCursor = (next: (current: number) => number) => {
    setDetailTop(0)
    setCursors((all) => all.map((c, i) => (i === tab ? Math.max(0, Math.min(next(Math.min(c, items.length - 1)), items.length - 1)) : c)))
  }
  const switchTo = (next: number) => { setTab((next + tabs.length) % tabs.length); setDetailTop(0) }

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

  const copied = (what: string, result: Copied): Toast => (result.program
    ? { text: `copied ${what} as Markdown`, tone: 'good' }
    : { text: `copied ${what} via OSC 52 · also in ${result.file}`, tone: 'good' })
  const copyOne = () => {
    const finding = opened.review?.findings.find((f) => f.findingId === selected?.id)
    if (!finding) return setMessage({ text: 'Nothing to copy here: select a finding first.' })
    setMessage(copied(finding.title ?? finding.rule, copy(findingMarkdown(finding, opened.marks.get(finding.findingId)), `reviewkit-${opened.run.id}-${finding.findingId}.md`)))
  }
  const copyAll = () => {
    if (!opened.review) return setMessage({ text: 'This run kept only its Markdown report: nothing to copy here.' })
    const n = orderedFindings(opened.review).length
    setMessage(copied(`${n} finding${n === 1 ? '' : 's'}`, copy(findingsMarkdown(opened.review, opened.marks), `reviewkit-${opened.run.id}-findings.md`)))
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
    if (input === 'y') return copyOne()
    if (input === 'Y') return copyAll()
    // tab moves through the panes, then to the sidebar; shift-tab back.
    if (key.tab && key.shift) return pane === 'detail' ? setPane('list') : hasNav ? focusNav() : undefined
    if (key.tab) return split && pane === 'list' ? setPane('detail') : hasNav ? (setPane('list'), focusNav()) : switchTo(tab + 1)
    if (split && (input === 'l' || key.rightArrow)) return setPane('detail')
    if (split && (input === 'h' || key.leftArrow)) return setPane('list')
    if (!split && (input === 'l' || key.rightArrow)) return switchTo(tab + 1)
    if (!split && (input === 'h' || key.leftArrow)) return switchTo(tab - 1)
    if (input === ']') return switchTo(tab + 1)
    if (input === '[') return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= tabs.length) return switchTo(Number(input) - 1)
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
      return (onBack ?? onPick)()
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

  const detailInner = detailWidth - PANE_X
  const details = split && selected ? detailRows(selected.id, selected.details(), detailInner, 0) : []
  const detailShown: Row[] = details.length ? details : [{ key: 'none', node: <Text color={MUTED}>{rows.length ? 'Select a row to see its details.' : ''}</Text> }]
  const maxTop = Math.max(0, detailShown.length - bodyHeight)
  const top = Math.min(detailTop, maxTop)

  const statusLeft = (() => {
    if (mode.name === 'filter') return <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse>{' '}</Text><Text color={MUTED}>  enter keep · esc clear</Text></Text>
    if (mode.name === 'kind') return <Text><Text bold>Dismiss as:</Text> {KINDS.map((k) => `${k.key} ${k.kind}`).join(' · ')}<Text color={MUTED}> · esc cancel</Text></Text>
    if (mode.name === 'reason') return <Text><Text bold>{mode.ask}:</Text> {mode.text}<Text inverse>{' '}</Text></Text>
    return undefined
  })()

  const review = opened.review
  const verdict = review && verdictOf(review)
  const verdictWord = verdict ? verdict.text.split(' · ')[0].toLowerCase() : ''
  const headerRight = verdict && width >= 70
    ? <Text><Badge tone={verdict.tone} bold>{verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'} {verdictWord}</Badge> <Badge tone={riskTone(review!.verdict.risk)}>risk {review!.verdict.risk}</Badge></Text>
    : undefined
  const headerRightWidth = verdict && width >= 70 ? badgeWidth(`x ${verdictWord}`) + 1 + badgeWidth(`risk ${review!.verdict.risk}`) : 0
  const crumb = `report  ›  ${review ? subjectText(review) : opened.run.subject} · ${review?.level ?? opened.run.level}${review?.title ? ` · ${review.title}` : ''}`

  const commands: Command[] = [
    { id: 'copy-one', label: 'Copy this finding as Markdown', key: 'y', ...(onFinding ? {} : { reason: 'select a finding' }), run: copyOne },
    { id: 'copy-all', label: 'Copy all findings as Markdown', key: 'Y', ...(review ? {} : { reason: 'no review.json' }), run: copyAll },
    { id: 'file', label: 'File this finding', key: 'f', ...(onFinding ? {} : { reason: 'select a finding' }), run: startFile },
    { id: 'dismiss', label: 'Dismiss this finding', key: 'd', ...(onFinding ? {} : { reason: 'select a finding' }), run: () => setMode({ name: 'kind', findingId: selected!.id }) },
    { id: 'filter', label: 'Filter the rows', key: '/', run: () => setMode({ name: 'filter' }) },
    { id: 'editor', label: 'Open path:line in the editor', key: 'e', ...(selected?.location ? {} : { reason: 'no path:line here' }), run: () => void openEditor() },
  ]

  // The verdict's own line, the first thing in the list pane, so it reads before the findings.
  const verdictRow: Row[] = verdict ? [{ key: 'verdict', node: <Text bold color={TONE[verdict.tone]}>{verdict.tone === 'bad' ? '✗' : verdict.tone === 'warn' ? '!' : '✓'} {verdict.text}</Text> }, { key: 'verdict-gap', node: <Text> </Text> }] : []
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
      sub={{ heading: 'Report', entries: tabs.map((t) => ({ label: t, count: countOf(t, review) })), active: tab, pick: switchTo }}
      mode={mode.name === 'filter' ? 'FILTER' : mode.name === 'kind' || mode.name === 'reason' ? 'DECIDE' : 'BROWSE'}
      keys={tabName === 'Findings' ? HELP.findings : HELP.other}
      hide={hide}
      statusLeft={statusLeft}
      statusRight={items.length ? `${cursor + 1}/${items.length}` : undefined}
      toast={message}
      commands={commands}
      typing={mode.name !== 'browse'}
    >
      <Box flexDirection="row" width={body.width} height={body.height}>
        <Pane title={`${tabName}${countOf(tabName, review) !== undefined ? ` · ${countOf(tabName, review)}` : ''}${filter ? `  /${filter}` : ''}`} width={listWidth} height={body.height} focused={active && pane === 'list'}>
          <Viewport rows={allRows} focus={listFocus} height={bodyHeight} width={listInner} />
        </Pane>
        {split ? (
          <Pane title={selected && tabName === 'Findings' ? (review?.findings.find((f) => f.findingId === selected.id)?.title ?? 'Details') : 'Details'} width={detailWidth} height={body.height} focused={active && pane === 'detail'}>
            <Viewport rows={detailShown.slice(top)} focus={[0, 0]} height={bodyHeight} width={detailInner} />
          </Pane>
        ) : null}
      </Box>
    </Shell>
  )
}
