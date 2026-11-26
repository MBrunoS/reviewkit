/**
 * History (#124): the runs of this repository, the runs still going first,
 * which open in run progress, then the finished reviews `reviewkit status`
 * lists, newest first, with the same columns: target, head, level and its
 * profile's label, when it finished and how many findings. Enter jumps into a
 * run; `n` starts a new review in the start wizard; `s` opens settings and doctor.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { runLevelText } from '../history'
import { matches } from '../model'
import type { RunSummary } from '../source'
import { ACCENT, C, GLYPH, MUTED, STAGE_GLYPH, TONE } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import { edited } from '../components/input'

/** The history's keys that don't work now: esc with nowhere to go back to, n where no review can start, s without settings. */
function hidden({ back, start, settings }: { back: boolean; start: boolean; settings: boolean }): string[] {
  return [...(back ? [] : ['esc']), ...(start ? [] : ['n']), ...(settings ? [] : ['s'])]
}

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : '-')

/** The head column appears from this width; the date column from 70. */
const HEAD_FROM = 90

export function RunPicker({ runs, current, width, height, onOpen, onBack, onNew, onSettings }: {
  runs: RunSummary[]
  current?: string
  width: number
  height: number
  onOpen: (id: string) => void
  /** Undefined when there is nothing to go back to. */
  onBack?: () => void
  /** Opens the start wizard; undefined when it can't open. */
  onNew?: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav } = useShell()
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const [help, setHelp] = useState(false)
  const shown = runs.filter((run) => matches(filter, run.id, run.subject, runLevelText(run), run.head, run.state))
  const going = runs.filter((run) => run.state !== 'finished').length
  const [cursor, setCursor] = useState(() => Math.max(0, shown.findIndex((run) => run.id === current)))
  const at = Math.min(cursor, Math.max(0, shown.length - 1))

  useInput((input, key) => {
    if (help) return
    if (key.tab && !filtering && hasNav) return focusNav()
    if (filtering) {
      if (key.return || key.escape) { if (key.escape) setFilter(''); return setFiltering(false) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursor(0) }
      return
    }
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return filter ? setFilter('') : onBack?.()
    if (input === '/') return setFiltering(true)
    if (input === 'n' && onNew) return onNew()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, shown.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if ((key.return || input === ' ') && shown[at]) return onOpen(shown[at].id)
  }, { isActive: active })

  const hide = hidden({ back: Boolean(onBack), start: Boolean(onNew), settings: Boolean(onSettings) })
  if (help) return <KeyHelp screen="history" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  const idWidth = Math.max(4, ...runs.map((run) => run.id.length)) + 2
  const labelWidth = Math.max(12, ...runs.map((run) => runLevelText(run).length + 1))
  const header: Row = {
    key: 'header',
    node: <Text color={MUTED} bold>{'  '}{'RUN'.padEnd(idWidth)}{'TARGET'.padEnd(11)}{inner >= HEAD_FROM ? 'HEAD'.padEnd(13) : ''}{'LEVEL'.padEnd(labelWidth)}{inner >= 50 ? 'STATE' : ''}</Text>,
  }
  const rows: Row[] = shown.length
    ? shown.map((run, i) => ({
      key: run.id,
      bg: i === at && active ? C.selectedBg : undefined,
      fg: i === at && active ? C.selectedFg : undefined,
      node: (
        <Text>
          <Text color={i === at && !active ? ACCENT : undefined} bold={i === at}>{i === at ? `${GLYPH.cursor} ` : '  '}{run.id.padEnd(idWidth)}</Text>
          {run.subject.padEnd(10)} {inner >= HEAD_FROM ? <Text color={i === at && active ? undefined : MUTED}>{run.head.slice(0, 12).padEnd(13)}</Text> : null}{runLevelText(run).padEnd(labelWidth)}
          {run.state === 'finished'
            ? <Text color={i === at && active ? undefined : MUTED}>{inner >= 50 ? `${when(run.finishedAt)}  ` : ''}{!run.codeFindings ? '' : `${run.findings} finding${run.findings === 1 ? '' : 's'}`}</Text>
            : <Text color={run.state === 'active' || run.state === 'preparing' ? C.info : TONE.warn}>{run.state === 'active' || run.state === 'preparing' ? STAGE_GLYPH.running : '!'} {run.state === 'active' ? 'running' : run.state}{inner >= 50 ? <Text color={MUTED}>{`  since ${when(run.createdAt)}`}</Text> : null}</Text>}
          {run.id === current ? <Text color={MUTED}>  (open)</Text> : null}
        </Text>
      ),
    }))
    : [{ key: 'empty', node: <Text color={MUTED}>{runs.length ? `Nothing matches /${filter}.` : `No reviews in this repository yet. ${onNew ? 'n starts one here, or ' : 'Start one with '}/review <N> in Claude Code or $review <N> in Codex; \`reviewkit doctor\` checks the setup first.`}</Text> }]

  const selected = shown[at]
  const opens = selected ? (selected.state === 'finished' ? 'enter opens its report' : 'enter follows its progress') : ''
  const summary = `${going ? `${going} still going · ` : ''}${runs.length - going} finished · newest first · as \`reviewkit status\` lists them`
  const listHeight = Math.max(1, body.height - PANE_Y - 2)
  return (
    <Shell
      width={width}
      height={height}
      crumb="history"
      headerRight={width >= 60 && opens ? <Text color={MUTED}>{opens}</Text> : undefined}
      headerRightWidth={width >= 60 ? opens.length : 0}
      mode={filtering ? 'FILTER' : 'BROWSE'}
      keys={HELP.picker}
      hide={hide}
      statusLeft={filtering ? <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse> </Text></Text> : undefined}
      statusRight={shown.length ? `${at + 1}/${shown.length}` : undefined}
      commands={[
        { id: 'new', label: 'Start a new review', key: 'n', ...(onNew ? {} : { reason: 'no review can start here' }), run: () => onNew?.() },
        { id: 'open', label: selected ? `Open ${selected.id}` : 'Open the selected run', key: 'enter', ...(selected ? {} : { reason: 'nothing selected' }), run: () => selected && onOpen(selected.id) },
        { id: 'filter', label: 'Filter the runs', key: '/', run: () => setFiltering(true) },
      ]}
      typing={filtering}
    >
      <Pane title={`Runs · ${runs.length}${filter ? `  /${filter}` : ''}`} width={body.width} height={body.height} focused={active}>
        <Text color={MUTED} wrap="truncate-end">{summary}</Text>
        <Viewport rows={[header]} focus={[0, 0]} height={1} width={inner} />
        <Viewport rows={rows} focus={[at, at]} height={listHeight} width={inner} />
      </Pane>
    </Shell>
  )
}
