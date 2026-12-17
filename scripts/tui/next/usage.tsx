/**
 * Usage in the walkthrough (`u` in the inbox, or the ⚙ menu): counts over every
 * review in this repository, in seven tabs (Tokens, Runs, Findings, Yield,
 * Rules, Stages, Lite). The tabs are built by usage-views.tsx, the numbers
 * `reviewkit status --verbose` and `--json` print. It changes nothing.
 */
import { useEffect, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import type { RepoAnalytics, RepoOverview } from '../../review/overview'
import { copiedMessage } from '../clipboard'
import { safeText, truncate } from '../model'
import type { ReviewSource } from '../source'
import { C, GLYPH, MUTED, PLAIN, TONE } from '../theme'
import { Viewport, type Row } from '../components/Viewport'
import {
  ANALYTICS_VIEWS, OVERVIEW_VIEWS, percent, readAnalytics, readOverview, showsShare, tabText, USAGE_MORE, USAGE_MORE_SHORT, USAGE_READING, USAGE_TABS,
  type Line, type TabView,
} from '../usage-views'
import { columnOf } from './frame'
import { Hit } from './mouse'

export function Usage({ source, width, height, active, onBack, onNote, onClearNote, onHints, onHelp, onQuit, copy }: {
  source: ReviewSource
  width: number
  /** The rows the screen has, under the header and above the hints. */
  height: number
  active: boolean
  onBack: () => void
  onNote: (text: string, tone?: 'good' | 'bad' | 'warn') => void
  onClearNote: () => void
  onHints: (hints: string[]) => void
  onHelp: () => void
  onQuit: () => void
  copy: (text: string, name: string) => { program?: string; file?: string }
}) {
  const [{ overview, error: overviewError }] = useState<{ overview?: RepoOverview; error?: string }>(() => readOverview(source))
  // Read once, the first time a tab needs it, and kept while the screen is open.
  const [analytics, setAnalytics] = useState<{ analytics?: RepoAnalytics; error?: string }>()
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<Record<number, number>>({})
  useEffect(() => { onHints(['esc back', '↑↓ choose', '←→ tab', 'c copy row', 't copy tab', '? keys']) }, [])

  const tabName = USAGE_TABS[tab]!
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

  const note = (text: string, tone?: 'good' | 'bad' | 'warn') => onNote(safeText(text), tone)
  /** `c`: the selected row. */
  const copyRow = () => {
    const line = lines[at]
    if (!overview || !line) return note(`Nothing to copy here: ${error ? 'usage can’t be read' : reading ? 'still reading' : 'no row selected'}.`)
    note(copiedMessage(`${line.label.trim().toLowerCase()} (${tabName.toLowerCase()})`, copy(`${line.copy}\n`, `reviewkit-usage-${tabName.toLowerCase()}-row.txt`)), 'good')
  }
  /** `t`: the whole tab. */
  const copyTab = () => {
    if (!overview || error) return note('Nothing to copy here: usage can’t be read.')
    if (reading) return note('Nothing to copy yet: still reading.')
    note(copiedMessage(`the ${tabName.toLowerCase()} tab`, copy(tabText(tabName, view, overview.repository), `reviewkit-usage-${tabName.toLowerCase()}.txt`)), 'good')
  }

  useInput((input, key) => {
    onClearNote()
    const plain = !key.ctrl && !key.meta
    if (key.escape) return onBack()
    if (input === 'q' && plain) return onQuit()
    if (input === '?' && plain) return onHelp()
    if (input === 'c' && plain) return copyRow()
    if (input === 't' && plain) return copyTab()
    if (key.tab && key.shift) return switchTo(tab - 1)
    if (key.tab || (input === 'l' && plain) || key.rightArrow || input === ']') return switchTo(tab + 1)
    if ((input === 'h' && plain) || key.leftArrow || input === '[') return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= USAGE_TABS.length) return switchTo(Number(input) - 1)
    if (input === 'j' || key.downArrow) return move(at + 1)
    if (input === 'k' || key.upArrow) return move(at - 1)
    if (input === 'g' || key.home) return move(0)
    if (input === 'G' || key.end) return move(lines.length - 1)
  }, { isActive: active })

  const column = columnOf(width)
  const inner = column.width
  // Under the title, the tab row and a gap: what is left is the notes, rows, the selected row's details and the foot line.
  const room = Math.max(1, height - 3)
  // What goes when the rows are few: the foot line first, then the selected row's details, then the notes.
  const foot = room >= 12
  const details = !!view.details && room >= 10
  const notes = room >= 8 ? view.notes : []
  const rowsHeight = Math.max(1, room - (notes.length ? notes.length + 1 : 0) - (foot ? 2 : 0) - (details ? 2 : 0))
  // Every tab by name takes (number, label, two spaces) each; narrower than that, only the open one keeps its name.
  const crowded = USAGE_TABS.reduce((sum, label, i) => sum + `${i + 1} ${label}`.length + 2, 0) > inner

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
    if (entry.kind === 'heading') { rows.push({ key: `h:${i}`, node: <Text bold color={C.accent}>{GLYPH.finding} {entry.text}</Text> }); continue }
    const here = lines.indexOf(entry) === at
    const filled = here && active
    if (here) focusRow = rows.length
    const label = `${'  '.repeat(entry.depth)}${entry.label}`
    const filledShare = Math.min(1, Math.max(0, entry.share ?? 0))
    const bar = barWidth >= 6 && entry.share !== undefined ? Math.max(filledShare > 0 ? 1 : 0, Math.round(filledShare * barWidth)) : 0
    rows.push({
      key: `r:${i}`,
      bg: filled && !PLAIN ? C.selectedBg : undefined,
      fg: filled ? C.selectedFg : undefined,
      node: (
        <Text wrap="truncate-end">
          <Text color={here && !filled ? C.accent : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
          <Text bold={here || !entry.depth} color={filled ? undefined : entry.color}>{truncate(label, labelWidth - 1).padEnd(labelWidth)}</Text>
          <Text bold={!entry.depth}>{entry.value.padStart(valueWidth)}</Text>
          {pctWidth ? <Text color={filled ? undefined : MUTED}>{percent(showsShare(entry) ? entry.share : undefined).padStart(pctWidth)}</Text> : null}
          {barWidth >= 6 ? <Text color={filled ? undefined : entry.depth ? MUTED : C.accent}>{` ${'█'.repeat(bar)}${' '.repeat(Math.max(0, barWidth - bar))}`}</Text> : null}
          {extraWidth ? <Text color={filled ? undefined : MUTED}>{`  ${truncate(entry.extra ?? '', extraWidth - 2)}`}</Text> : null}
        </Text>
      ),
    })
  }

  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      <Box width={inner} justifyContent="space-between">
        <Text bold wrap="truncate-end">Usage{overview ? <Text color={MUTED}>{`  ›  ${overview.repository}`}</Text> : null}</Text>
        <Text color={MUTED}>{lines.length > 1 ? `${at + 1}/${lines.length}` : ''}</Text>
      </Box>
      <Box width={inner} height={1} flexShrink={0}>
        {USAGE_TABS.map((label, i) => (
          <Box key={label} marginRight={2} flexShrink={0}>
            <Hit keys={String(i + 1)}>
              <Text bold={i === tab} color={i === tab ? C.accent : MUTED} underline={i === tab}>{i === tab || !crowded ? `${i + 1} ${label}` : String(i + 1)}</Text>
            </Hit>
          </Box>
        ))}
      </Box>
      <Text> </Text>
      {error ? <Text color={TONE.bad} wrap="wrap">{safeText(error)}</Text> : (
        <Box flexDirection="column" width={inner} height={room}>
          {notes.map((n, i) => <Text key={`n:${i}`} color={n.color ?? MUTED} wrap="truncate-end">{n.text}</Text>)}
          {notes.length ? <Text> </Text> : null}
          <Viewport rows={rows} focus={[focusRow, focusRow]} height={rowsHeight} width={inner} />
          {details ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text wrap="truncate-end">{!lines[at] ? ' ' : lines[at].detail ? `${lines[at].label}: ${lines[at].detail}` : lines[at].copy}</Text></Box> : null}
          {foot ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text color={MUTED} dimColor wrap="truncate-end">{inner >= USAGE_MORE.length ? USAGE_MORE : USAGE_MORE_SHORT}</Text></Box> : null}
        </Box>
      )}
    </Box>
  )
}
