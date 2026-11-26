/**
 * Usage (#154): counts over every review in this repository, in three tabs.
 * Tokens: the input tokens finished runs used, over every level by stage, then
 * per level by stage, each with its share and a bar. Runs: every run by how it
 * stands now (finished, going, interrupted, abandoned and why), then per level.
 * Findings: what became of them (filed, dismissed by kind, resolved, open,
 * unknown). All of it is `repoOverview` (overview.ts), the numbers
 * `reviewkit status --verbose` and the analytics page show. `c` copies the
 * selected row, `C` the tab. It reads once when it opens and changes nothing.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { LEVELS } from '../../review/depth'
import type { RepoOverview, RunCounts, TokenCount } from '../../review/overview'
import { formatTokens } from '../../review/usage'
import { copiedMessage } from '../clipboard'
import { safeText, truncate } from '../model'
import type { ReviewSource } from '../source'
import { ACCENT, C, GLYPH, MUTED, TONE } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'

export const USAGE_TABS = ['Tokens', 'Runs', 'Findings'] as const
type TabName = (typeof USAGE_TABS)[number]

/** Where to look for more: the dim line at the foot of every tab. */
export const USAGE_MORE = 'More: reviewkit status --verbose · analytics page: reviewkit status --open'
const USAGE_MORE_SHORT = 'More: reviewkit status --verbose'

/** A selectable row: a name, its count, its share of what it is part of, and the line `c` copies. */
interface Line {
  kind: 'row'
  label: string
  /** How far it is indented under the rows it is part of: 0 for a total. */
  depth: number
  value: string
  /** 0..1 of the whole the bar is drawn against; undefined draws no bar. */
  share?: number
  /** After the bar where there is room: runs, calls. */
  extra?: string
  color?: string
  copy: string
}
type Entry = Line | { kind: 'heading'; text: string } | { kind: 'gap' }

interface TabView {
  /** Muted lines over the rows: what the tab counts. */
  notes: { text: string; color?: string }[]
  entries: Entry[]
}

const count = (n: number) => n.toLocaleString('en-US')
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`
const percent = (share: number | undefined) => (share === undefined ? '' : `${Math.round(share * 100)}%`)
const share = (part: number, whole: number) => (whole > 0 ? part / whole : 0)
const title = (level: string) => level.charAt(0).toUpperCase() + level.slice(1)

/** Levels lite → standard → deep → ultra, then any other level by name. */
export function levelOrder(a: string, b: string): number {
  const at = (level: string) => { const i = (LEVELS as readonly string[]).indexOf(level); return i < 0 ? LEVELS.length : i }
  return at(a) - at(b) || a.localeCompare(b)
}

function tokensTab(overview: RepoOverview): TabView {
  const { tokens } = overview
  const { measured, unmeasured } = tokens.runs
  const notes: TabView['notes'] = [
    { text: `Input tokens, cache included, of ${plural(measured, 'finished run')}` },
    ...(unmeasured ? [{ text: `${plural(unmeasured, 'run')} without a usage record, left out`, color: TONE.warn }] : []),
  ]
  if (!measured) {
    return { notes, entries: [{ kind: 'row', label: 'No usage recorded yet', depth: 0, value: '', copy: 'Tokens: no finished run has a usage record yet' }] }
  }
  const tokenLine = (label: string, of: string, used: TokenCount, whole: number, depth: number): Line => ({
    kind: 'row', label, depth, value: formatTokens(used.inputTokens), share: share(used.inputTokens, whole),
    extra: plural(used.calls, 'call'),
    copy: `${of}: ${count(used.inputTokens)} input tokens (${formatTokens(used.inputTokens)}, ${percent(share(used.inputTokens, whole))}), ${plural(used.calls, 'call')}`
      + `, output ${count(used.tokens.output)}`,
  })
  const entries: Entry[] = [
    tokenLine('Every level', `Tokens, every level (${plural(measured, 'run')})`, tokens.total, tokens.total.inputTokens, 0),
    ...tokens.stages.map((stage) => tokenLine(stage.stage, `Tokens, every level, ${stage.stage}`, stage, tokens.total.inputTokens, 1)),
  ]
  for (const level of [...tokens.levels].sort((a, b) => levelOrder(a.level, b.level))) {
    const runs = level.runs.measured
      ? `${plural(level.runs.measured, 'run')}${level.runs.unmeasured ? `, ${count(level.runs.unmeasured)} unmeasured` : ''}`
      : `${plural(level.runs.unmeasured, 'run')}, unmeasured`
    entries.push({ kind: 'gap' })
    if (!level.runs.measured) {
      entries.push({ kind: 'row', label: title(level.level), depth: 0, value: '-', extra: runs, copy: `Tokens, ${level.level}: not measured (${runs})` })
      continue
    }
    entries.push({ ...tokenLine(title(level.level), `Tokens, ${level.level} (${runs})`, level.total, tokens.total.inputTokens, 0), extra: runs })
    for (const stage of level.stages) entries.push(tokenLine(stage.stage, `Tokens, ${level.level}, ${stage.stage}`, stage, level.total.inputTokens, 1))
  }
  return { notes, entries }
}

/** A RunCounts as rows: the total, then each outcome, and why runs stopped where any did. */
function runLines(runs: RunCounts, of: string): Line[] {
  const line = (label: string, n: number, sub = false, color?: string): Line => ({
    kind: 'row', label, depth: sub ? 2 : 1, value: count(n), share: share(n, runs.total), color,
    copy: `${of}, ${label.toLowerCase()}: ${count(n)} of ${count(runs.total)}`,
  })
  const { interrupted, abandoned } = runs
  return [
    { ...line('Finished', runs.finished), color: TONE.good },
    line('Still going', runs.active, false, runs.active ? C.info : undefined),
    ...(runs.preparing ? [line('Preparing', runs.preparing, false, C.info)] : []),
    line('Interrupted', interrupted.total, false, interrupted.total ? TONE.warn : undefined),
    ...(interrupted.failed ? [line('failed', interrupted.failed, true)] : []),
    ...(interrupted.interrupted ? [line('stopped', interrupted.interrupted, true)] : []),
    ...(interrupted.unknown ? [line('why not recorded', interrupted.unknown, true)] : []),
    line('Abandoned', abandoned.total),
    ...(abandoned.cancelled ? [line('cancelled', abandoned.cancelled, true)] : []),
    ...(abandoned.replaced ? [line('replaced', abandoned.replaced, true)] : []),
    ...(abandoned.setupFailed ? [line('setup failed', abandoned.setupFailed, true)] : []),
    ...(abandoned.unknown ? [line('why not recorded', abandoned.unknown, true)] : []),
  ]
}

function runsTab(overview: RepoOverview): TabView {
  const { total, levels, notReviews } = overview.runs
  const notes: TabView['notes'] = [{ text: `Every run in this repository, by how it stands now${notReviews ? ` · ${plural(notReviews, 'QA run')} among them` : ''}` }]
  if (!total.total) return { notes, entries: [{ kind: 'row', label: 'No runs yet', depth: 0, value: '', copy: 'Runs: none yet' }] }
  const entries: Entry[] = [
    { kind: 'row', label: 'Every run', depth: 0, value: count(total.total), share: 1, copy: `Runs: ${count(total.total)}${notReviews ? `, ${plural(notReviews, 'QA run')} among them` : ''}` },
    ...runLines(total, 'Runs'),
    { kind: 'gap' },
    { kind: 'heading', text: 'By level' },
  ]
  for (const { level, runs } of [...levels].sort((a, b) => levelOrder(a.level, b.level))) {
    const stopped = runs.interrupted.total + runs.abandoned.total
    const going = runs.active + runs.preparing
    const parts = [`${count(runs.finished)} finished`, ...(going ? [`${count(going)} going`] : []), ...(stopped ? [`${count(stopped)} stopped`] : [])]
    entries.push({
      kind: 'row', label: title(level), depth: 0, value: count(runs.total), share: share(runs.total, total.total), extra: parts.join(' · '),
      copy: `Runs, ${level}: ${count(runs.total)} (${parts.join(', ')}; ${count(runs.interrupted.total)} interrupted, ${count(runs.abandoned.total)} abandoned)`,
    })
  }
  return { notes, entries }
}

function findingsTab(overview: RepoOverview): TabView {
  const f = overview.findings
  const notes: TabView['notes'] = [
    { text: `Each finding once per PR, over ${plural(f.runs.tracked, 'code review')}${f.runs.untracked ? ` · ${plural(f.runs.untracked, 'older one')} without statuses` : ''}` },
  ]
  if (!f.total) return { notes, entries: [{ kind: 'row', label: 'No findings yet', depth: 0, value: '', copy: 'Findings: none yet' }] }
  const line = (label: string, n: number, { depth = 1, color, about }: { depth?: number; color?: string; about?: string } = {}): Line => ({
    kind: 'row', label, depth, value: count(n), share: share(n, f.total), color,
    copy: `Findings, ${label.toLowerCase()}: ${count(n)} of ${count(f.total)}${about ? ` (${about})` : ''}`,
  })
  const kinds = f.dismissedByKind
  const entries: Entry[] = [
    { kind: 'row', label: 'Every finding', depth: 0, value: count(f.total), share: 1, copy: `Findings: ${count(f.total)}, ${count(f.tracked)} followed by statuses` },
    line('Filed', f.filed, { color: TONE.good }),
    line('Dismissed', f.dismissed),
    ...(kinds.contradicted ? [line('contradicted', kinds.contradicted, { depth: 2 })] : []),
    ...(kinds.decided ? [line('decided', kinds.decided, { depth: 2 })] : []),
    ...(kinds['not-worth-it'] ? [line('not worth it', kinds['not-worth-it'], { depth: 2 })] : []),
    ...(kinds.unknown ? [line('kind not recorded', kinds.unknown, { depth: 2 })] : []),
    line('Resolved', f.resolved, { color: TONE.good, about: 'a later run no longer raised it; overlaps filed and dismissed' }),
    line('Open', f.open, { color: f.open ? TONE.warn : undefined, about: 'no decision, not resolved' }),
    ...(f.unknown ? [line('Unknown', f.unknown, { color: MUTED, about: 'from runs before finding statuses' })] : []),
  ]
  return {
    notes: [...notes, { text: 'Resolved overlaps filed and dismissed: they don’t sum.', color: MUTED }],
    entries,
  }
}

const VIEWS: Record<TabName, (overview: RepoOverview) => TabView> = { Tokens: tokensTab, Runs: runsTab, Findings: findingsTab }

/** A tab as plain text: what `C` copies. */
function tabText(tab: TabName, view: TabView, repository: string): string {
  const lines = [`Usage · ${tab} · ${repository}`, ...view.notes.map((note) => note.text), ...(tab === 'Findings' ? ['A filed or dismissed finding can be resolved later, by a run that no longer raises it.'] : []), '']
  for (const entry of view.entries) {
    if (entry.kind === 'gap') lines.push('')
    else if (entry.kind === 'heading') lines.push(entry.text)
    else lines.push(`${'  '.repeat(entry.depth)}${entry.label}: ${entry.value}${entry.share !== undefined && (entry.depth || entry.share < 1) ? ` (${percent(entry.share)})` : ''}${entry.extra ? ` · ${entry.extra}` : ''}`.trimEnd())
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`
}

/** Read the overview once: the source's, or why there is none. */
function readOverview(source: ReviewSource): { overview?: RepoOverview; error?: string } {
  if (!source.overview) return { error: 'Usage can’t be read here: this source keeps no usage.' }
  try {
    return { overview: source.overview() }
  } catch (error) {
    return { error: `Usage can’t be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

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
  const [{ overview, error }] = useState(() => readOverview(source))
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<Record<number, number>>({})
  const [help, setHelp] = useState(false)
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })

  const tabName = USAGE_TABS[tab]
  const view = overview ? VIEWS[tabName](overview) : { notes: [], entries: [] }
  const lines = view.entries.filter((entry): entry is Line => entry.kind === 'row')
  const at = Math.min(cursors[tab] ?? 0, Math.max(0, lines.length - 1))
  const move = (to: number) => setCursors((all) => ({ ...all, [tab]: Math.max(0, Math.min(to, lines.length - 1)) }))
  const switchTo = (to: number) => setTab((to + USAGE_TABS.length) % USAGE_TABS.length)

  /** `c`: the selected row. */
  const copyRow = () => {
    const line = lines[at]
    if (!overview || !line) return setToast({ text: `Nothing to copy here: ${error ? 'usage can’t be read' : 'no row selected'}.` })
    setToast({ text: copiedMessage(`${line.label.trim().toLowerCase()} (${tabName.toLowerCase()})`, copy(`${line.copy}\n`, `reviewkit-usage-${tabName.toLowerCase()}-row.txt`)), tone: 'good' })
  }
  /** `C`: the whole tab. */
  const copyTab = () => {
    if (!overview) return setToast({ text: 'Nothing to copy here: usage can’t be read.' })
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
    if (/^[1-3]$/.test(input)) return switchTo(Number(input) - 1)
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
  // What goes when the rows are few: the foot line first, then the notes.
  const foot = room >= 12
  const notes = room >= 8 ? view.notes : []
  const rowsHeight = Math.max(1, room - (notes.length ? notes.length + 1 : 0) - (foot ? 2 : 0))

  // Columns: a cursor, the name, the count, its share, a bar where there is room, then what else it says.
  const labelWidth = Math.min(22, Math.max(8, ...lines.map((line) => line.label.length + 2 * line.depth))) + 2
  const valueWidth = Math.max(5, ...lines.map((line) => line.value.length)) + 1
  const pctWidth = 6
  const extraWidth = inner >= 72 ? Math.min(30, Math.max(0, ...lines.map((line) => (line.extra ?? '').length))) + 2 : 0
  const barWidth = Math.min(30, inner - 2 - labelWidth - valueWidth - pctWidth - extraWidth - 1)
  const rows: Row[] = []
  let focusRow = 0
  for (const [i, entry] of view.entries.entries()) {
    if (entry.kind === 'gap') { rows.push({ key: `gap:${i}`, node: <Text> </Text> }); continue }
    if (entry.kind === 'heading') { rows.push({ key: `h:${i}`, node: <Text bold color={ACCENT}>{GLYPH.finding} {entry.text}</Text> }); continue }
    const here = lines.indexOf(entry) === at
    const filled = here && active
    if (here) focusRow = rows.length
    const label = `${'  '.repeat(entry.depth)}${entry.label}`
    const bar = barWidth >= 6 && entry.share !== undefined ? Math.max(entry.share > 0 ? 1 : 0, Math.round(entry.share * barWidth)) : 0
    rows.push({
      key: `r:${i}`,
      bg: filled ? C.selectedBg : undefined,
      fg: filled ? C.selectedFg : undefined,
      node: (
        <Text>
          <Text color={here && !filled ? ACCENT : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
          <Text bold={here || !entry.depth} color={filled ? undefined : entry.color}>{truncate(label, labelWidth - 1).padEnd(labelWidth)}</Text>
          <Text bold={!entry.depth}>{entry.value.padStart(valueWidth)}</Text>
          <Text color={filled ? undefined : MUTED}>{percent(entry.depth || (entry.share ?? 1) < 1 ? entry.share : undefined).padStart(pctWidth)}</Text>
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
        { id: 'copy-tab', label: `Copy the ${tabName.toLowerCase()} tab`, key: 'C', ...(overview ? {} : { reason: 'usage can’t be read' }), run: copyTab },
        ...USAGE_TABS.map((name, i) => ({ id: `tab:${name}`, label: `usage: ${name}`, key: String(i + 1), run: () => switchTo(i) })),
      ]}
    >
      <Pane tabs={USAGE_TABS.map((label) => ({ label }))} active={tab} width={body.width} height={body.height} focused={active}>
        {error ? <Text color={TONE.bad} wrap="wrap">{error}</Text> : (
          <Box flexDirection="column" width={inner} height={room}>
            {notes.map((note, i) => <Text key={`n:${i}`} color={note.color ?? MUTED} wrap="truncate-end">{note.text}</Text>)}
            {notes.length ? <Text> </Text> : null}
            <Viewport rows={rows} focus={[focusRow, focusRow]} height={rowsHeight} width={inner} />
            {foot ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text color={MUTED} dimColor wrap="truncate-end">{inner >= USAGE_MORE.length ? USAGE_MORE : USAGE_MORE_SHORT}</Text></Box> : null}
          </Box>
        )}
      </Pane>
    </Shell>
  )
}
