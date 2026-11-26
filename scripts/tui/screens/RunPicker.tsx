/**
 * Pick another run of this repository: the runs still going first, which open
 * in run progress, then the finished reviews `reviewkit status` lists, newest
 * first. `n` starts a new review in the start wizard.
 */
import { useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { matches } from '../model'
import type { RunSummary } from '../source'
import { ACCENT, GLYPH, MUTED, STAGE_GLYPH, TONE } from '../theme'
import { Footer, Rule } from '../components/Chrome'
import { HELP } from '../components/Help'
import { Viewport, type Row } from '../components/Viewport'
import { edited } from './ReportBrowser'

/** The picker's keys: esc only with somewhere to go back to, n only when a review can start here. */
function pickerHelp({ back, start }: { back: boolean; start: boolean }): string {
  let help: string = HELP.picker
  if (!back) help = help.replace(' · esc back', '')
  if (!start) help = help.replace(' · n new review', '')
  return help
}

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace('T', ' ') : '-')

export function RunPicker({ runs, current, width, height, onOpen, onBack, onNew }: {
  runs: RunSummary[]
  current?: string
  width: number
  height: number
  onOpen: (id: string) => void
  /** Undefined when there is nothing to go back to. */
  onBack?: () => void
  /** Opens the start wizard; undefined when it can't open. */
  onNew?: () => void
}) {
  const { exit } = useApp()
  const [filter, setFilter] = useState('')
  const [filtering, setFiltering] = useState(false)
  const shown = runs.filter((run) => matches(filter, run.id, run.subject, run.level, run.label ?? 'review', run.state))
  const going = runs.filter((run) => run.state !== 'finished').length
  const [cursor, setCursor] = useState(() => Math.max(0, shown.findIndex((run) => run.id === current)))
  const at = Math.min(cursor, Math.max(0, shown.length - 1))

  useInput((input, key) => {
    if (filtering) {
      if (key.return || key.escape) { if (key.escape) setFilter(''); return setFiltering(false) }
      const next = edited(filter, input, key)
      if (next !== undefined) { setFilter(next); setCursor(0) }
      return
    }
    if (input === 'q') return exit()
    if (key.escape) return filter ? setFilter('') : onBack?.()
    if (input === '/') return setFiltering(true)
    if (input === 'n' && onNew) return onNew()
    if (input === 'j' || key.downArrow) return setCursor(Math.min(at + 1, shown.length - 1))
    if (input === 'k' || key.upArrow) return setCursor(Math.max(at - 1, 0))
    if ((key.return || input === ' ') && shown[at]) return onOpen(shown[at].id)
  })

  const idWidth = Math.max(4, ...runs.map((run) => run.id.length)) + 2
  const rows: Row[] = shown.length
    ? shown.map((run, i) => ({
      key: run.id,
      node: (
        <Text>
          <Text color={i === at ? ACCENT : undefined} bold={i === at}>{i === at ? `${GLYPH.cursor} ` : '  '}{run.id.padEnd(idWidth)}</Text>
          {run.subject.padEnd(10)} {`${run.level}${run.label ? ` ${run.label}` : ''}`.padEnd(12)}
          {run.state === 'finished'
            ? <Text color={MUTED}>{width >= 70 ? `${when(run.finishedAt)}  ` : ''}{!run.codeFindings ? '' : `${run.findings} finding${run.findings === 1 ? '' : 's'}`}</Text>
            : <Text color={run.state === 'active' || run.state === 'preparing' ? ACCENT : TONE.warn}>{run.state === 'active' || run.state === 'preparing' ? STAGE_GLYPH.running : '!'} {run.state === 'active' ? 'running' : run.state}{width >= 70 ? <Text color={MUTED}>{`  since ${when(run.createdAt)}`}</Text> : null}</Text>}
          {run.id === current ? <Text color={MUTED}>  (open)</Text> : null}
        </Text>
      ),
    }))
    : [{ key: 'empty', node: <Text color={MUTED}>{runs.length ? `Nothing matches /${filter}.` : `No reviews in this repository yet. ${onNew ? 'n starts one here, or ' : 'Start one with '}/review <N> in Claude Code or $review <N> in Codex; \`reviewkit doctor\` checks the setup first.`}</Text> }]

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0}><Text bold wrap="truncate-end">ReviewKit · reviews in this repository</Text></Box>
      <Box height={1} width={width} flexShrink={0}><Text color={MUTED} wrap="truncate-end">{going ? `${going} still going · ` : ''}{runs.length - going} finished · newest first</Text></Box>
      <Rule width={width} />
      <Viewport rows={rows} focus={[at, at]} height={Math.max(1, height - 4)} width={width} />
      <Footer width={width} left={filtering ? <Text><Text color={ACCENT}>/</Text>{filter}<Text inverse> </Text></Text> : <Text color={MUTED}>{filter ? `/${filter} · ` : ''}{pickerHelp({ back: Boolean(onBack), start: Boolean(onNew) })}</Text>} />
    </Box>
  )
}
