/**
 * History (#124): the runs of this repository as a list, the runs still going
 * first, then the finished reviews `reviewkit status` lists, newest first. A
 * row is what was reviewed, which run of it, its level, where it stands and
 * when; the selected run's id, head and times are in a pane under the list. Enter jumps into a
 * run; `n` starts a new review in the start wizard; `s` opens settings and doctor;
 * `c` copies the selected run, and `C` the list.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { copiedMessage } from '../clipboard'
import { runLevelText, shortRun } from '../history'
import { matches, safeText, truncate } from '../model'
import type { RunSummary } from '../source'
import { ACCENT, C, GLYPH, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { NEW_REVIEW, Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'
import { detailRows } from '../components/List'
import { edited } from '../components/input'

/** The history's keys that don't work now: esc with nowhere to go back to, n where no review can start, s without settings. */
function hidden({ back, start, settings }: { back: boolean; start: boolean; settings: boolean }): string[] {
  return [...(back ? [] : ['esc']), ...(start ? [] : ['n']), ...(settings ? [] : ['s'])]
}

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
  const { active, focusNav, hasNav, copy } = useShell()
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const [help, setHelp] = useState(false)
  const shown = runs.filter((run) => matches(filter, run.id, run.subject, runLevelText(run), run.head, run.state))
  const going = runs.filter((run) => run.state !== 'finished').length
  const [cursor, setCursor] = useState(() => Math.max(0, shown.findIndex((run) => run.id === current)))
  const at = Math.min(cursor, Math.max(0, shown.length - 1))

  /** `c`: the selected run, as the pane under the list has it. */
  const copyRun = () => {
    const run = shown[at]
    if (!run) return setToast({ text: 'Nothing to copy here: no run selected.' })
    const text = `${run.subject} · ${statusOf(run).text}\n${runFields(run).map(({ label, text }) => `${label}: ${text}`).join('\n')}\n`
    setToast({ text: copiedMessage(`run ${run.id}`, copy(text, `reviewkit-${run.id}.txt`)), tone: 'good' })
  }
  /** `C`: the list, as filtered, a run a line. */
  const copyList = () => {
    if (!shown.length) return setToast({ text: 'Nothing to copy here: no runs listed.' })
    const text = shown.map((run) => [run.id, run.subject, runLevelText(run), statusOf(run).text, dateOf(run.finishedAt ?? run.createdAt)].join(' · ')).join('\n')
    setToast({ text: copiedMessage(`${shown.length} run${shown.length === 1 ? '' : 's'}`, copy(`${text}\n`, 'reviewkit-history.txt')), tone: 'good' })
  }

  useInput((input, key) => {
    if (help) return
    setToast(undefined)
    if (filtering) {
      if (key.return || key.escape) { if (key.escape) setFilter(''); return setFiltering(false) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursor(0) }
      return
    }
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return filter ? setFilter('') : hasNav ? focusNav() : onBack?.()
    if (input === '/') return setFiltering(true)
    if (input === 'n' && !key.ctrl && onNew) return onNew()
    if (input === 'c') return copyRun()
    if (input === 'C') return copyList()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, shown.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if ((key.return || input === ' ') && shown[at]) return onOpen(shown[at].id)
  }, { isActive: active })

  const hide = hidden({ back: Boolean(onBack), start: Boolean(onNew), settings: Boolean(onSettings) })
  if (help) return <KeyHelp screen="history" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  // Tall enough, the selected run in full under the list: its id, head and times, which the rows leave out.
  const split = body.height >= DETAIL_FROM
  const detailHeight = split ? Math.max(7, Math.min(10, Math.floor(body.height * 0.35))) : 0
  const listHeight = Math.max(1, body.height - detailHeight - PANE_Y)

  // One row per run, as a list reads: what was reviewed, which run of it, the level, where it stands, and when.
  const subjectWidth = Math.min(28, Math.max(7, ...runs.map((run) => shortRun(run.subject).length))) + 2
  const seqWidth = Math.max(...runs.map((run) => seqOf(run).length), 2) + 2
  const levelWidth = Math.max(8, ...runs.map((run) => runLevelText(run).length)) + 2
  const whenWidth = inner >= 64 ? 13 : 0
  const rows: Row[] = []
  let focusRow = 0
  const sections: [string, RunSummary[]][] = [['Still going', shown.filter((run) => run.state !== 'finished')], ['Finished', shown.filter((run) => run.state === 'finished')]]
  for (const [heading, list] of sections) {
    if (!list.length) continue
    if (rows.length) rows.push({ key: `gap:${heading}`, node: <Text> </Text> })
    rows.push({ key: `h:${heading}`, node: <Text bold color={heading === 'Finished' ? undefined : C.info}>{GLYPH.finding} {heading} <Text color={MUTED}>{list.length}</Text></Text> })
    for (const run of list) {
      const i = shown.indexOf(run)
      const here = i === at
      const filled = here && active
      if (here) focusRow = rows.length
      const status = statusOf(run)
      const room = Math.max(0, inner - 2 - subjectWidth - seqWidth - levelWidth - whenWidth)
      rows.push({
        key: run.id,
        bg: filled ? C.selectedBg : undefined,
        fg: filled ? C.selectedFg : undefined,
        node: (
          <Text>
            <Text color={here && !filled ? ACCENT : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
            <Text bold={here}>{truncate(shortRun(run.subject), subjectWidth - 2).padEnd(subjectWidth)}</Text>
            <Text color={filled ? undefined : MUTED}>{seqOf(run).padEnd(seqWidth)}{runLevelText(run).padEnd(levelWidth)}</Text>
            <Text color={filled ? undefined : status.color}>{truncate(`${status.text}${run.id === current ? ' · open' : ''}`, room).padEnd(room)}</Text>
            {whenWidth ? <Text color={filled ? undefined : MUTED}>{dateOf(run.finishedAt ?? run.createdAt).padStart(whenWidth)}</Text> : null}
          </Text>
        ),
      })
    }
  }
  if (!rows.length) rows.push({ key: 'empty', node: <Text color={MUTED}>{runs.length ? `Nothing matches /${filter}.` : `No reviews in this repository yet. ${onNew ? 'n starts one here, or ' : 'Start one with '}/review <N> in Claude Code or $review <N> in Codex; \`reviewkit doctor\` checks the setup first.`}</Text> })

  const selected = shown[at]
  // The sections count the runs; the title row says the order.
  const summary = 'newest first'
  const details: Row[] = selected ? detailRows(selected.id, runFields(selected), inner, 0) : []

  return (
    <Shell
      width={width}
      height={height}
      crumb="history"
      mode={filtering ? 'FILTER' : 'BROWSE'}
      keys={HELP.picker}
      hide={hide}
      statusLeft={filtering ? <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse> </Text></Text> : undefined}
      statusRight={shown.length ? `${at + 1}/${shown.length}` : undefined}
      toast={toast}
      commands={[
        { id: 'new', label: NEW_REVIEW, key: 'n', ...(onNew ? {} : { reason: 'no review can start here' }), run: () => onNew?.() },
        { id: 'open', label: selected ? `Open ${selected.id}` : 'Open the selected run', key: 'enter', ...(selected ? {} : { reason: 'nothing selected' }), run: () => selected && onOpen(selected.id) },
        { id: 'filter', label: 'Filter the runs', key: '/', run: () => setFiltering(true) },
        { id: 'copy-run', label: 'Copy this run', key: 'c', ...(selected ? {} : { reason: 'nothing selected' }), run: copyRun },
        { id: 'copy-runs', label: 'Copy the list of runs', key: 'C', ...(shown.length ? {} : { reason: 'no runs listed' }), run: copyList },
      ]}
      typing={filtering}
    >
      <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane title={`Runs · ${runs.length}`} right={filter ? `/${filter}` : summary} width={body.width} height={body.height - detailHeight} focused={active}>
          <Viewport rows={rows} focus={[focusRow, focusRow]} height={listHeight} width={inner} />
        </Pane>
        {split && selected ? (
          <Pane title={shortRun(selected.subject)} right={statusOf(selected).text} width={body.width} height={detailHeight}>
            <Viewport rows={details} focus={[0, 0]} height={detailHeight - PANE_Y} width={inner} />
          </Pane>
        ) : null}
      </Box>
    </Shell>
  )
}

/** The selected run in full: what the pane under the list shows, and `c` copies. */
function runFields(run: RunSummary): { label: string; text: string }[] {
  return [
    { label: 'Run', text: run.id },
    { label: 'Target', text: run.target },
    { label: 'Head', text: run.head },
    { label: 'Level', text: runLevelText(run) },
    { label: 'Started', text: dateOf(run.createdAt) },
    ...(run.finishedAt ? [{ label: 'Finished', text: dateOf(run.finishedAt) }] : [{ label: 'State', text: run.state === 'active' ? 'running' : run.state }]),
    ...(run.state === 'finished' && run.codeFindings ? [{ label: 'Findings', text: String(run.findings) }] : []),
  ]
}

/** The body's rows from which the selected run gets a pane under the list. */
const DETAIL_FROM = 22

/** `117-2` → `#2`: which run of its target, as the CLI numbers them. */
const seqOf = (run: RunSummary): string => `#${run.id.split('-').pop()}`

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `2026-11-25T13:22:26Z` → `Nov 25 13:22`, as the state database keeps it (UTC). */
function dateOf(iso: string | null): string {
  if (!iso) return '-'
  const month = MONTHS[Number(iso.slice(5, 7)) - 1] ?? iso.slice(5, 7)
  return `${month} ${Number(iso.slice(8, 10))} ${iso.slice(11, 16)}`
}

/** Where a run stands, in a word or two, and its colour: running, interrupted, its findings, or a QA run. */
function statusOf(run: RunSummary): { text: string; color?: string } {
  if (run.state === 'active' || run.state === 'preparing') return { text: `${STAGE_GLYPH.running} running`, color: C.info }
  if (run.state !== 'finished') return { text: `! ${run.state}`, color: TONE.warn }
  if (!run.codeFindings) return { text: `${TONE_GLYPH.good} done`, color: TONE.good }
  return run.findings
    ? { text: `${run.findings} finding${run.findings === 1 ? '' : 's'}`, color: undefined }
    : { text: `${TONE_GLYPH.good} no findings`, color: TONE.good }
}
