/**
 * The report browser (#124): the verdict first, then the findings, the
 * reading guide and, for a QA run, the hand-off. `f` and `d` record the
 * reviewer's decision through the same function as `finding file|dismiss`.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput, type Key } from 'ink'
import { checkoutFile, openInEditor } from '../editor'
import { layoutOf, safeText, type Review } from '../model'
import type { OpenedRun, ReviewSource } from '../source'
import { ACCENT, MUTED, TONE } from '../theme'
import { Footer, Header, Rule, TabBar } from '../components/Chrome'
import { layout, type Section } from '../components/List'
import { findingSections, guideSections, handoffSections } from '../components/tabs'
import { Viewport, type Row } from '../components/Viewport'
import { HELP, KeyHelp, keysLine } from '../components/Help'

/**
 * What the reviewer can do from here, by the command it runs. Only commands a
 * person types (`audience: 'user'` in cli.ts) may appear; a test checks it.
 */
export const ACTIONS = [
  { key: 'f', command: 'finding file', does: 'record that you filed the finding, and where' },
  { key: 'd', command: 'finding dismiss', does: 'dismiss it: contradicted, decided or not worth it' },
  { key: 'r', command: 'status', does: 'history: pick another run, finished or still going' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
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

interface Message { text: string; tone?: keyof typeof TONE }

function tabsOf(review: Review | undefined): string[] {
  if (!review) return ['Report']
  if (layoutOf(review) === 'cases') return ['Hand-off', 'Reading guide']
  return ['Findings', 'Reading guide', ...(review.manualChecks?.length ? ['Manual checks'] : [])]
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

/** Text typed into a prompt: the new value, or undefined when the key isn't text. */
export function edited(value: string, input: string, key: Key): string | undefined {
  if (key.backspace || key.delete) return value.slice(0, -1)
  if (key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) return undefined
  return input ? value + safeText(input.replace(/[\r\n]+/g, ' ')) : undefined
}

export function ReportBrowser({ opened, source, width, height, onPick, onReload, onSettings }: {
  opened: OpenedRun
  source: ReviewSource
  width: number
  height: number
  onPick: () => void
  onReload: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit, suspendTerminal } = useApp()
  const tabs = tabsOf(opened.review)
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<number[]>(() => tabs.map(() => 0))
  const [expanded, setExpanded] = useState(false)
  const [filter, setFilter] = useState('')
  const [mode, setMode] = useState<Mode>({ name: 'browse' })
  const [message, setShown] = useState<Message | undefined>()
  // Messages carry paths, editor errors and refusals: drawn only as safe text.
  const setMessage = (next: Message | undefined) => setShown(next && { ...next, text: safeText(next.text) })
  const [busy, setBusy] = useState(false)

  const bodyHeight = Math.max(1, height - 5)
  const tabName = tabs[tab]
  const sections = opened.review ? sectionsOf(tabName, opened, width) : []
  let built = layout(sections, { cursor: cursors[tab], expanded, width, filter })
  // The filter may have left fewer items than the cursor's index: select the last.
  const cursor = Math.min(cursors[tab], Math.max(0, built.items.length - 1))
  if (cursor !== cursors[tab]) built = layout(sections, { cursor, expanded, width, filter })
  const { rows, items, ranges } = built
  const selected = items[cursor]
  const setCursor = (next: (current: number) => number) =>
    setCursors((all) => all.map((c, i) => (i === tab ? Math.max(0, Math.min(next(Math.min(c, items.length - 1)), items.length - 1)) : c)))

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
    if (input === 'j' || key.downArrow) return setCursor((c) => c + 1)
    if (input === 'k' || key.upArrow) return setCursor((c) => c - 1)
    if (key.pageDown || (key.ctrl && input === 'd')) return setCursor((c) => c + Math.max(1, Math.floor(bodyHeight / 2)))
    if (key.pageUp || (key.ctrl && input === 'u')) return setCursor((c) => c - Math.max(1, Math.floor(bodyHeight / 2)))
    if (input === 'g' || key.home) return setCursor(() => 0)
    if (input === 'G' || key.end) return setCursor(() => items.length - 1)
    if (key.return || input === ' ') return setExpanded((e) => !e)
    // esc undoes the nearest thing first: the filter, then an expanded row, then the report itself, for history.
    if (key.escape) {
      if (filter) return setFilter('')
      if (expanded) return setExpanded(false)
      return onPick()
    }
    const switchTo = (next: number) => { setTab((next + tabs.length) % tabs.length) }
    if (key.tab && key.shift) return switchTo(tab - 1)
    if (key.tab || input === 'l' || key.rightArrow) return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow) return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= tabs.length) return switchTo(Number(input) - 1)
    if (input === 'e' || input === 'o') return void openEditor()
    if ((input === 'f' || input === 'd') && tabName === 'Findings' && selected) {
      if (busy) return setMessage({ text: 'still recording the last decision' })
      if (input === 'f') return setMode({ name: 'reason', findingId: selected.id, action: 'file', ask: 'Where you filed it: a link or a short note (optional)', text: '' })
      return setMode({ name: 'kind', findingId: selected.id })
    }
  })

  if (mode.name === 'help') return <KeyHelp screen="report" width={width} height={height} hide={onSettings ? [] : ['s']} onClose={() => setMode({ name: 'browse' })} />

  const body: Row[] = rows.length ? rows : [{ key: 'empty', node: <Text color={MUTED}>{emptyText(tabName, opened, filter)}</Text> }]
  const focus = !ranges.length ? ([0, 0] as const) : ranges[cursor]

  const footer = (() => {
    if (mode.name === 'filter') return <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse>{' '}</Text><Text color={MUTED}>  enter keep · esc clear</Text></Text>
    if (mode.name === 'kind') return <Text><Text bold>Dismiss as:</Text> {KINDS.map((k) => `${k.key} ${k.kind}`).join(' · ')}<Text color={MUTED}> · esc cancel</Text></Text>
    if (mode.name === 'reason') return <Text><Text bold>{mode.ask}:</Text> {mode.text}<Text inverse>{' '}</Text></Text>
    if (message) return <Text color={message.tone ? TONE[message.tone] : undefined}>{message.text}</Text>
    const prefix = filter ? `/${filter} · ` : ''
    const counter = items.length ? `${cursor + 1}/${items.length}`.length + 1 : 0
    const keys = keysLine(tabName === 'Findings' ? HELP.findings : HELP.other, width - prefix.length - counter, onSettings ? [] : ['s'])
    return <Text color={MUTED}>{prefix}{keys}</Text>
  })()

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Header review={opened.review} runId={opened.run.id} level={opened.run.level} width={width} />
      <TabBar tabs={tabs} active={tab} width={width} />
      <Rule width={width} />
      <Viewport rows={body} focus={focus} height={bodyHeight} width={width} />
      <Footer width={width} left={footer} right={items.length && mode.name === 'browse' && !message ? `${cursor + 1}/${items.length}` : undefined} />
    </Box>
  )
}
