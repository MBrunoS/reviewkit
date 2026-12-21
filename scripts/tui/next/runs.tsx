/**
 * A review's runs, newest first (`o` inside a review): each with its level,
 * how it stands, when, how many findings, and what was done to it after its
 * report. Enter opens a run's stages (the running screen shows any run, going
 * or finished); esc goes back to the review.
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { runLevelText, shortRun } from '../history'
import { matches, runDate, runState, safeText, truncate } from '../model'
import type { OpenedTarget, RunSummary } from '../source'
import { editLine, lineOf, type Line } from '../components/input'
import { Caret } from '../components/Caret'
import { C, MUTED, PLAIN, TONE, TONE_GLYPH } from '../theme'
import { columnOf } from './frame'
import { Hit } from './mouse'

const STATE_TONE: Record<string, string | undefined> = { finished: TONE.good, running: C.accent, 'waiting for you': TONE.warn, interrupted: TONE.warn, cancelled: MUTED, expired: MUTED }

export function Runs({ target, width, height, active, view, onView, onTyping, onOpen, onBack, onHelp, onQuit }: {
  target: OpenedTarget
  width: number
  /** The rows the screen has, under the header and above the hints. */
  height: number
  active: boolean
  /** Open a run's stages. */
  onOpen: (run: RunSummary) => void
  onBack: () => void
  onHelp: () => void
  onQuit: () => void
  /** Where the list was left (cursor and filter), so coming back from a run's stages finds it as it was. */
  view?: { cursor: number; filter?: string }
  onView: (view: { cursor: number; filter?: string }) => void
  /** Whether a filter is being typed (the app then leaves its own keys and the mouse alone). */
  onTyping: (typing: boolean) => void
}) {
  // Newest first; the target lists them oldest first.
  const all = [...target.runs].reverse()
  const [filter, setFilter] = useState<string | undefined>(view?.filter)
  // Typing the filter; Enter keeps it and goes back to choosing, esc clears it.
  const [typing, setTyping] = useState(false)
  const [filterAt, setFilterAt] = useState(0)
  const typed = useRef<Line>(lineOf())
  useEffect(() => { onTyping(typing) }, [typing])
  useEffect(() => () => onTyping(false), [])
  const [cursor, setCursor] = useState(view?.cursor ?? 0)
  const runs = filter ? all.filter((run) => matches(filter, run.id, run.level, run.label ?? '', run.head, runState(run))) : all
  const at = Math.min(cursor, Math.max(0, runs.length - 1))
  useEffect(() => { onView({ cursor: at, ...(filter ? { filter } : {}) }) }, [at, filter])
  const column = columnOf(width)
  const inner = column.width
  // Two rows to the title and the gap; each run takes two, a line and what was done after.
  const room = Math.max(1, height - 2)
  const per = 2
  const count = Math.max(1, Math.floor(room / per))
  const first = Math.max(0, Math.min(at - Math.floor(count / 2), Math.max(0, runs.length - count)))

  useInput((input, key) => {
    if (typing) {
      if (key.escape) { setTyping(false); return setFilter(undefined) }
      if (key.return) { setTyping(false); return setFilter((now) => now || undefined) }
      // From the ref, not from this render's state: two keys in one tick both edit the latest line.
      const before = typed.current
      const next = editLine(before, input, key)
      if (!next) return
      typed.current = next
      setFilterAt(next.at)
      if (next.text !== before.text) { setCursor(0); setFilter(next.text || undefined) }
      return
    }
    if (key.escape) return filter ? setFilter(undefined) : onBack()
    if (input === '?') return onHelp()
    if (input === 'q') return onQuit()
    if (input === '/') { setTyping(true); typed.current = lineOf(); setFilterAt(0); return setFilter('') }
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, runs.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(0, at - 1))
    if (input === 'g' || key.home) return setCursor(0)
    if (input === 'G' || key.end) return setCursor(runs.length - 1)
    if (key.return || input === ' ') return runs[at] ? onOpen(runs[at]!) : undefined
  }, { isActive: active })

  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      <Box width={inner} justifyContent="space-between">
        <Text bold wrap="truncate-end">Runs<Text color={MUTED}>{`  ›  ${safeText(target.subject)}`}</Text></Text>
        <Text color={MUTED} wrap="truncate-end">{typing ? <>filter: <Caret line={{ text: filter ?? '', at: filterAt }} width={inner - 20} /></> : filter ? `filter: ${filter}  ·  ${runs.length} run${runs.length === 1 ? '' : 's'}` : `${runs.length} run${runs.length === 1 ? '' : 's'}`}</Text>
      </Box>
      <Text> </Text>
      {runs.length === 0 ? <Text color={MUTED}>{filter ? 'No run matches.' : 'No runs.'}</Text> : null}
      {runs.slice(first, first + count).map((run, i) => {
        const selected = first + i === at
        const state = runState(run)
        const line = `${shortRun(run.id)}  ${runLevelText(run)}  ${runDate(run.finishedAt ?? run.createdAt)}  ${run.codeFindings ? `${run.findings} finding${run.findings === 1 ? '' : 's'}` : 'no code findings'}  ${run.head.slice(0, 7)}`
        return (
          <Box key={run.id} flexDirection="column" width={inner} flexShrink={0}>
            <Hit fill onClick={() => onOpen(run)}>
              <Text wrap="truncate-end" backgroundColor={selected && !PLAIN ? C.selectedBg : undefined} color={selected ? C.selectedFg : undefined} bold={selected}>
                {selected ? '› ' : '  '}<Text color={selected ? undefined : STATE_TONE[state]}>{state === 'finished' ? TONE_GLYPH.good : state === 'cancelled' || state === 'expired' ? '·' : '●'}</Text>{` ${truncate(safeText(line), Math.max(10, inner - 6))}`}
              </Text>
            </Hit>
            <Text color={MUTED} wrap="truncate-end">{`    ${state}${run.lastAction ? ` · ${safeText(run.lastAction.text)} (${run.lastAction.via})` : ''}`}</Text>
          </Box>
        )
      })}
    </Box>
  )
}
