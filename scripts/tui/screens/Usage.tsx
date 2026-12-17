/** Usage (#154, #167): the old screen. Its tabs are built in usage-views.tsx. */
import { useEffect, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { copiedMessage } from '../clipboard'
import { safeText, truncate } from '../model'
import type { ReviewSource } from '../source'
import { ACCENT, C, GLYPH, MUTED, TONE } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import {
  ANALYTICS_VIEWS, OVERVIEW_VIEWS, percent, readAnalytics, readOverview, showsShare, tabText, USAGE_MORE, USAGE_MORE_SHORT, USAGE_READING, USAGE_TABS,
  type Line, type TabView,
} from '../usage-views'
import type { RepoAnalytics, RepoOverview } from '../../review/overview'

export { USAGE_MORE, USAGE_READING, USAGE_TABS } from '../usage-views'

export function Usage({ source, width, height, onBack, onPick, onSettings }: {
  source: ReviewSource
  width: number
  height: number
  onBack: () => void
  /** History. */
  onPick: () => void
  /** Settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const [{ overview, error: overviewError }] = useState(() => readOverview(source))
  // Read once, the first time a tab needs it, and kept while the screen is open.
  const [analytics, setAnalytics] = useState<{ analytics?: RepoAnalytics; error?: string }>()
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<Record<number, number>>({})
  const [help, setHelp] = useState(false)
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })

  const tabName = USAGE_TABS[tab]
  const fromExport = ANALYTICS_VIEWS[tabName]
  useEffect(() => {
    if (!fromExport || analytics || !overview) return
    // After this frame, so the tab and "Reading…" show before the read holds the screen.
    const timer = setTimeout(() => setAnalytics(readAnalytics(source)), 0)
    return () => clearTimeout(timer)
  }, [fromExport, analytics, overview, source])
  const error = overviewError ?? (fromExport ? analytics?.error : undefined)
  const reading = !!overview && !!fromExport && !analytics
  const view: TabView = !overview || error ? { notes: [], entries: [] }
    : fromExport ? (analytics?.analytics ? fromExport(analytics.analytics) : { notes: [{ text: USAGE_READING }], entries: [] })
    : OVERVIEW_VIEWS[tabName]!(overview)
  const lines = view.entries.filter((entry): entry is Line => entry.kind === 'row')
  const at = Math.min(cursors[tab] ?? 0, Math.max(0, lines.length - 1))
  const move = (to: number) => setCursors((all) => ({ ...all, [tab]: Math.max(0, Math.min(to, lines.length - 1)) }))
  const switchTo = (to: number) => setTab((to + USAGE_TABS.length) % USAGE_TABS.length)

  /** `c`: the selected row. */
  const copyRow = () => {
    const line = lines[at]
    if (!overview || !line) return setToast({ text: `Nothing to copy here: ${error ? 'usage can’t be read' : reading ? 'still reading' : 'no row selected'}.` })
    setToast({ text: copiedMessage(`${line.label.trim().toLowerCase()} (${tabName.toLowerCase()})`, copy(`${line.copy}\n`, `reviewkit-usage-${tabName.toLowerCase()}-row.txt`)), tone: 'good' })
  }
  /** `C`: the whole tab. */
  const copyTab = () => {
    if (!overview || error) return setToast({ text: 'Nothing to copy here: usage can’t be read.' })
    if (reading) return setToast({ text: 'Nothing to copy yet: still reading.' })
    setToast({ text: copiedMessage(`the ${tabName.toLowerCase()} tab`, copy(tabText(tabName, view, overview.repository), `reviewkit-usage-${tabName.toLowerCase()}.txt`)), tone: 'good' })
  }

  useInput((input, key) => {
    if (help) return
    setToast(undefined)
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return hasNav ? focusNav() : onBack()
    if (input === 'c') return copyRow()
    if (input === 'C') return copyTab()
    if (input === 'r') return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'l' || key.rightArrow || input === ']') return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow || input === '[') return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= USAGE_TABS.length) return switchTo(Number(input) - 1)
    if (input === 'j' || key.downArrow) return move(at + 1)
    if (input === 'k' || key.upArrow) return move(at - 1)
    if (input === 'g' || key.home) return move(0)
    if (input === 'G' || key.end) return move(lines.length - 1)
  }, { isActive: active })

  const hide = onSettings ? [] : ['s']
  if (help) return <KeyHelp screen="usage" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  const room = body.height - PANE_Y
  // What goes when the rows are few: the foot line first, then the selected row's details, then the notes.
  const foot = room >= 12
  const details = !!view.details && room >= 10
  const notes = room >= 8 ? view.notes : []
  const rowsHeight = Math.max(1, room - (notes.length ? notes.length + 1 : 0) - (foot ? 2 : 0) - (details ? 2 : 0))

  // Columns: a cursor, the name, the count, its share, a bar where there is room, then what else it says.
  const labelWidth = Math.min(22, Math.max(8, ...lines.map((line) => line.label.length + 2 * line.depth))) + 2
  const valueWidth = Math.max(5, ...lines.map((line) => line.value.length)) + 1
  // A tab whose rows have no share draws neither percentages nor bars, and gives their room to the rest.
  const shares = lines.some((line) => line.share !== undefined)
  const pctWidth = shares ? 6 : 0
  const extraWidth = inner >= 72 ? Math.min(view.extraMax ?? 30, Math.max(0, ...lines.map((line) => (line.extra ?? '').length))) + 2 : 0
  const barWidth = shares ? Math.min(30, inner - 2 - labelWidth - valueWidth - pctWidth - extraWidth - 1) : 0
  const rows: Row[] = []
  let focusRow = 0
  for (const [i, entry] of view.entries.entries()) {
    if (entry.kind === 'gap') { rows.push({ key: `gap:${i}`, node: <Text> </Text> }); continue }
    if (entry.kind === 'heading') { rows.push({ key: `h:${i}`, node: <Text bold color={ACCENT}>{GLYPH.finding} {entry.text}</Text> }); continue }
    const here = lines.indexOf(entry) === at
    const filled = here && active
    if (here) focusRow = rows.length
    const label = `${'  '.repeat(entry.depth)}${entry.label}`
    const filledShare = Math.min(1, Math.max(0, entry.share ?? 0))
    const bar = barWidth >= 6 && entry.share !== undefined ? Math.max(filledShare > 0 ? 1 : 0, Math.round(filledShare * barWidth)) : 0
    rows.push({
      key: `r:${i}`,
      bg: filled ? C.selectedBg : undefined,
      fg: filled ? C.selectedFg : undefined,
      node: (
        <Text>
          <Text color={here && !filled ? ACCENT : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
          <Text bold={here || !entry.depth} color={filled ? undefined : entry.color}>{truncate(label, labelWidth - 1).padEnd(labelWidth)}</Text>
          <Text bold={!entry.depth}>{entry.value.padStart(valueWidth)}</Text>
          {pctWidth ? <Text color={filled ? undefined : MUTED}>{percent(showsShare(entry) ? entry.share : undefined).padStart(pctWidth)}</Text> : null}
          {barWidth >= 6 ? <Text color={filled ? undefined : entry.depth ? MUTED : ACCENT}>{` ${'█'.repeat(bar)}${' '.repeat(Math.max(0, barWidth - bar))}`}</Text> : null}
          {extraWidth ? <Text color={filled ? undefined : MUTED}>{`  ${truncate(entry.extra ?? '', extraWidth - 2)}`}</Text> : null}
        </Text>
      ),
    })
  }

  return (
    <Shell
      width={width}
      height={height}
      crumb={`usage${overview ? `  ›  ${overview.repository}` : ''}`}
      mode="BROWSE"
      keys={HELP.usage}
      hide={hide}
      statusRight={lines.length > 1 ? `${at + 1}/${lines.length}` : undefined}
      toast={toast}
      commands={[
        { id: 'copy-row', label: 'Copy this row', key: 'c', ...(overview && lines[at] ? {} : { reason: 'nothing selected' }), run: copyRow },
        { id: 'copy-tab', label: `Copy the ${tabName.toLowerCase()} tab`, key: 'C', ...(overview && !error ? reading ? { reason: 'still reading' } : {} : { reason: 'usage can’t be read' }), run: copyTab },
        ...USAGE_TABS.map((name, i) => ({ id: `tab:${name}`, label: `usage: ${name}`, key: String(i + 1), run: () => switchTo(i) })),
      ]}
    >
      <Pane tabs={USAGE_TABS.map((label) => ({ label }))} active={tab} width={body.width} height={body.height} focused={active}>
        {error ? <Text color={TONE.bad} wrap="wrap">{error}</Text> : (
          <Box flexDirection="column" width={inner} height={room}>
            {notes.map((note, i) => <Text key={`n:${i}`} color={note.color ?? MUTED} wrap="truncate-end">{note.text}</Text>)}
            {notes.length ? <Text> </Text> : null}
            <Viewport rows={rows} focus={[focusRow, focusRow]} height={rowsHeight} width={inner} />
            {details ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text wrap="truncate-end">{!lines[at] ? ' ' : lines[at].detail ? `${lines[at].label}: ${lines[at].detail}` : lines[at].copy}</Text></Box> : null}
            {foot ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text color={MUTED} dimColor wrap="truncate-end">{inner >= USAGE_MORE.length ? USAGE_MORE : USAGE_MORE_SHORT}</Text></Box> : null}
          </Box>
        )}
      </Pane>
    </Shell>
  )
}
