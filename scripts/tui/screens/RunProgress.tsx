/**
 * Run progress (#124): a run still going, read from the state database every
 * second. The stage graph (runs.ts), the elapsed time, the input tokens
 * against the soft budget, the revert check, and a budget checkpoint when one
 * waits for the reviewer. It changes nothing: the agent session runs the
 * review, and this screen watches. Once the run finishes, enter opens its report.
 */
import { useEffect, useRef, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { runLevelText } from '../history'
import { safeText, truncate, wrap } from '../model'
import {
  checkpointLines, REVERT_TONE, runLine, settled, STAGE_TONE, stageDetail, stageElapsed, tokensLine,
  type RunProgress as Progress, type Usage,
} from '../progress'
import type { ReviewSource } from '../source'
import { ACCENT, C, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, badgeWidth, Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'

/** How often the database is read: often enough to look live, cheap enough to leave open all day. */
export const POLL_MS = 1000
/** How often the host logs are measured for tokens: reading them takes a while, so much less often. */
export const MEASURE_MS = 15_000
/** A measurement slower than this means large logs: the next one waits BACKOFF_MS instead. */
export const SLOW_MEASURE_MS = 300
export const BACKOFF_MS = 60_000

/**
 * What the reviewer can do from here, by the command it stands for. Only
 * commands a person types (`audience: 'user'` in cli.ts) may appear; a test
 * checks it. The budget checkpoint is answered in the agent session, so it is
 * shown, not offered (see checkpointLines).
 */
export const PROGRESS_ACTIONS = [
  { key: 'enter', command: 'ui', does: 'open the report once the run finishes' },
  { key: 'r', command: 'status', does: 'history: pick another run' },
  { key: 's', command: 'settings', does: 'settings and doctor, read-only' },
] as const

type Colour = keyof typeof TONE | 'muted' | 'accent' | undefined
const colour = (tone: Colour): string | undefined => (tone === 'muted' ? MUTED : tone === 'accent' ? ACCENT : tone ? TONE[tone] : undefined)

/** Reads the run, or the reason it can't be read, without throwing into the render. */
function read(source: ReviewSource, id: string, measured: number | null | undefined): { progress?: Progress; error?: string } {
  try {
    return { progress: source.progress(id, measured) }
  } catch (error) {
    return { error: safeText((error as Error).message) }
  }
}

export function RunProgress({ source, id, width, height, pollMs = POLL_MS, measureMs = MEASURE_MS, onReport, onPick, onBack = onPick, onSettings }: {
  source: ReviewSource
  id: string
  width: number
  height: number
  pollMs?: number
  measureMs?: number
  onReport: (id: string) => void
  /** History (`r`). */
  onPick: () => void
  /** esc: the screen this one was opened from; history when there is none. */
  onBack?: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav } = useShell()
  const measured = useRef<number | null | undefined>(undefined)
  /** Set by the read that finds the run stopped, before React re-renders and clears the timers. */
  const stopped = useRef(false)
  const [state, setState] = useState(() => read(source, id, undefined))
  const [now, setNow] = useState(() => Date.now())
  const [usage, setUsage] = useState<Usage & { at: number }>()
  const [scroll, setScroll] = useState(0)
  const [help, setHelp] = useState(false)
  const progress = state.progress
  const done = progress ? settled(progress) : false

  // Poll the database until the run stops changing; the cleanup stops it on exit and when the screen closes.
  useEffect(() => {
    if (done) return
    const timer = setInterval(() => {
      if (stopped.current) return
      setNow(Date.now())
      const next = read(source, id, measured.current)
      if (next.progress && settled(next.progress)) stopped.current = true
      // A failed read keeps the last good one on screen, under the error.
      setState((previous) => (next.progress ? next : { progress: previous.progress, error: next.error }))
    }, pollMs)
    return () => clearInterval(timer)
  }, [source, id, pollMs, done])

  // Measure the tokens from the host logs: soon after the first frame, then measureMs after each
  // measurement ends (BACKOFF_MS after a slow one). The measurement runs in a child process and
  // resolves later, so the screen and its keys never wait for it; closing the screen stops it.
  useEffect(() => {
    if (done) return
    const abort = new AbortController()
    let busy = false
    let due = 0
    const measure = () => {
      if (busy || stopped.current || Date.now() < due) return
      busy = true
      const started = Date.now()
      source.measure(id, abort.signal).then(
        (result) => {
          if (abort.signal.aborted || stopped.current) return
          measured.current = result.used
          setUsage({ ...result, at: Date.now() })
          const next = read(source, id, result.used)
          if (next.progress && settled(next.progress)) stopped.current = true
          if (next.progress) setState(next)
        },
        (error: unknown) => {
          if (!abort.signal.aborted) setUsage({ used: null, gaps: [safeText((error as Error).message)], at: Date.now() })
        },
      ).finally(() => {
        busy = false
        due = Date.now() + (Date.now() - started > SLOW_MEASURE_MS ? BACKOFF_MS : measureMs)
      })
    }
    const first = setTimeout(measure, 0)
    // Checks once a second whether a measurement is due.
    const timer = setInterval(measure, Math.min(pollMs, measureMs))
    return () => {
      abort.abort()
      clearTimeout(first)
      clearInterval(timer)
    }
  }, [source, id, pollMs, measureMs, done])

  const body = shellBody(width, height, hasNav)
  const twoPanes = body.width >= 140
  const stagesWidth = twoPanes ? Math.floor(body.width * 0.56) : body.width
  const sideWidth = body.width - stagesWidth
  const sideInner = sideWidth - PANE_X
  const checkpoint = progress ? checkpointLines(progress).flatMap((text) => wrap(text, (twoPanes ? sideInner : stagesWidth - PANE_X) - 2)) : []
  // One pane: the status, tokens and revert lines and the checkpoint go above the stages.
  const above = twoPanes ? 0 : 5 + checkpoint.length
  const bodyHeight = Math.max(1, body.height - PANE_Y - above)
  const stageCount = progress?.stages.length ?? 0
  // Connectors between the stages when they all fit with them.
  const linked = stageCount * 2 - 1 <= bodyHeight
  const stageRows = linked ? stageCount * 2 - 1 : stageCount
  const maxScroll = Math.max(0, stageRows - bodyHeight)
  const offset = Math.min(scroll, maxScroll)

  useInput((input, key) => {
    if (help) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return onBack()
    if (input === 'r') return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (key.return && progress?.state === 'finished') return onReport(id)
    if (input === 'j' || key.downArrow) return setScroll(Math.min(offset + 1, maxScroll))
    if (input === 'k' || key.upArrow) return setScroll(Math.max(0, offset - 1))
    if (key.tab && hasNav) return focusNav()
  }, { isActive: active })

  const hide = onSettings ? [] : ['s']
  if (help) return <KeyHelp screen="progress" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  if (!progress) {
    return (
      <Shell width={width} height={height} crumb={`progress  ›  run ${id}`} mode="LIVE" keys={['r history']} statusLeft={state.error ? <Text color={TONE.bad}>{state.error}</Text> : undefined}>
        <Pane title="Run" width={body.width} height={body.height}>
          <Text color={TONE.bad} wrap="wrap">{state.error ?? `run ${id} can't be read`}</Text>
        </Pane>
      </Shell>
    )
  }

  const line = runLine(progress, now)
  const lineGlyph = line.tone === 'accent' ? STAGE_GLYPH.running : TONE_GLYPH[line.tone]
  const tokens = tokensLine(progress.budget, usage?.gaps ?? [], usage && !done ? now - usage.at : undefined)

  const stagesInner = stagesWidth - PANE_X
  // One pane: the tokens line wraps under its label, always on two rows, so a new
  // measurement never moves the stages (and redraws them all).
  const tokenLines = twoPanes ? [] : twoRows(tokens.text, stagesInner - 8)
  const revertLines = twoPanes ? [] : twoRows(`${progress.revert.state} · ${progress.revert.text}`, stagesInner - 8)
  const stageWidth = Math.max(...progress.stages.map((s) => s.stage.length)) + 1
  const rows: Row[] = progress.stages.flatMap((stage, i) => {
    const time = stageElapsed(stage, now)
    const running = stage.state === 'running'
    const glyph = STAGE_GLYPH[stage.state]
    const row: Row = {
      key: stage.stage,
      node: (
        <Text>
          <Text color={colour(STAGE_TONE[stage.state])} bold>{`${glyph} `}</Text>
          <Text bold={running} color={stage.state === 'pending' || stage.state === 'skipped' ? MUTED : undefined}>{stage.stage.padEnd(stageWidth)}</Text>
          {stagesInner >= 60 ? <Text color={colour(STAGE_TONE[stage.state])}>{stage.state.padEnd(8)}</Text> : null}
          <Text color={MUTED}>{time.padStart(7)}  </Text>
          <Text color={stage.state === 'failed' ? TONE.bad : MUTED}>{stageDetail(stage)}</Text>
        </Text>
      ),
    }
    const done_ = stage.state === 'done'
    return linked && i < progress.stages.length - 1 ? [row, { key: `${stage.stage}:link`, node: <Text color={done_ ? TONE.good : C.border}>│</Text> }] : [row]
  })

  const used = progress.budget.used
  const budget = progress.budget.tokens
  const share = used !== null && budget ? Math.min(1, used / budget) : undefined
  const barWidth = Math.max(8, Math.min(30, (twoPanes ? sideInner : stagesInner) - 2))
  const bar = share === undefined ? null : (
    <Text>
      <Text color={share > 0.9 ? TONE.bad : share > 0.7 ? TONE.warn : TONE.good}>{'█'.repeat(Math.round(share * barWidth))}</Text>
      <Text color={C.border}>{'░'.repeat(barWidth - Math.round(share * barWidth))}</Text>
      <Text color={MUTED}> {Math.round(share * 100)}%</Text>
    </Text>
  )

  const status: Row[] = [
    { key: 'state', node: <Text bold color={colour(line.tone)}>{lineGlyph} {line.text}</Text> },
    { key: 'gap1', node: <Text> </Text> },
    { key: 'tokens-h', node: <Text color={MUTED}>Input tokens</Text> },
    ...(bar ? [{ key: 'bar', node: bar }] : []),
    ...wrap(tokens.text, Math.max(10, sideInner)).map((text, i) => ({ key: `tokens:${i}`, node: <Text color={colour(tokens.tone)}>{text}</Text> })),
    { key: 'gap2', node: <Text> </Text> },
    { key: 'revert-h', node: <Text color={MUTED}>Revert check</Text> },
    { key: 'revert', node: <Text color={colour(REVERT_TONE[progress.revert.state])}>{progress.revert.state}</Text> },
    ...wrap(progress.revert.text, Math.max(10, sideInner)).map((text, i) => ({ key: `revert:${i}`, node: <Text color={MUTED}>{text}</Text> })),
    ...(checkpoint.length ? [{ key: 'gap3', node: <Text> </Text> }, ...checkpoint.map((text, i) => ({ key: `checkpoint:${i}`, node: <Text color={TONE.warn} bold={i === 0}>{`${i === 0 ? TONE_GLYPH.warn : ' '} ${text}`}</Text> }))] : []),
  ]

  const headerRight = width >= 70 ? <Badge tone={line.tone === 'accent' ? 'info' : line.tone}>{lineGlyph} {progress.state === 'active' ? 'running' : progress.state}</Badge> : undefined
  const headerRightWidth = width >= 70 ? badgeWidth(`x ${progress.state === 'active' ? 'running' : progress.state}`) : 0

  return (
    <Shell
      width={width}
      height={height}
      crumb={`progress  ›  run ${progress.run.id} · ${progress.run.subject} · ${runLevelText(progress.run)}`}
      headerRight={headerRight}
      headerRightWidth={headerRightWidth}
      mode={done ? 'DONE' : 'LIVE'}
      keys={progress.state === 'finished' ? HELP.progressDone : HELP.progress}
      hide={hide}
      statusLeft={state.error ? <Text color={TONE.bad}>{state.error}</Text> : undefined}
      commands={[
        { id: 'open-report', label: 'Open the report', key: 'enter', ...(progress.state === 'finished' ? {} : { reason: 'the run is still going' }), run: () => onReport(id) },
      ]}
    >
      <Box flexDirection="row" width={body.width} height={body.height}>
        <Pane title={`Stages · ${progress.stages.filter((s) => s.state === 'done').length}/${progress.stages.length}`} width={stagesWidth} height={body.height} focused={active}>
          {!twoPanes ? (
            <>
              <Box height={1}><Text bold color={colour(line.tone)} wrap="truncate-end">{lineGlyph} {line.text}</Text></Box>
              {tokenLines.map((text, i) => <Box key={`tokens:${i}`} height={1}><Text wrap="truncate-end"><Text bold>{i ? '        ' : 'Tokens  '}</Text><Text color={colour(tokens.tone)}>{text}</Text></Text></Box>)}
              {revertLines.map((text, i) => {
                const state = progress.revert.state
                const head = i === 0 && text.startsWith(state)
                return <Box key={`revert:${i}`} height={1}><Text wrap="truncate-end"><Text bold>{i ? '        ' : 'Revert  '}</Text>{head ? <Text color={colour(REVERT_TONE[state])}>{state}</Text> : null}<Text color={MUTED}>{head ? text.slice(state.length) : text}</Text></Text></Box>
              })}
              {checkpoint.map((text, i) => <Box key={`checkpoint:${i}`} height={1}><Text color={TONE.warn} bold={i === 0} wrap="truncate-end">{`${i === 0 ? TONE_GLYPH.warn : ' '} ${text}`}</Text></Box>)}
            </>
          ) : null}
          <Viewport rows={rows} focus={[offset, Math.min(rows.length - 1, offset + bodyHeight - 1)]} height={bodyHeight} width={stagesInner} />
        </Pane>
        {twoPanes ? (
          <Pane title="Budget and checks" width={sideWidth} height={body.height}>
            <Viewport rows={status} focus={[0, 0]} height={body.height - PANE_Y} width={sideInner} />
          </Pane>
        ) : null}
      </Box>
    </Shell>
  )
}

/** `text` on exactly two rows of `width`, the second cut when it runs over: a line that keeps its place as it changes. */
function twoRows(text: string, width: number): [string, string] {
  const lines = wrap(text, Math.max(10, width))
  return [lines[0] ?? '', lines.length > 2 ? truncate(lines.slice(1).join(' '), Math.max(10, width)) : lines[1] ?? '']
}
