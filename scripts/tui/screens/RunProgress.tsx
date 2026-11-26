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
import { ACCENT, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { Footer, Rule } from '../components/Chrome'
import { HELP, KeyHelp, keysLine } from '../components/Help'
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

export function RunProgress({ source, id, width, height, pollMs = POLL_MS, measureMs = MEASURE_MS, onReport, onPick, onSettings }: {
  source: ReviewSource
  id: string
  width: number
  height: number
  pollMs?: number
  measureMs?: number
  onReport: (id: string) => void
  onPick: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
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

  const checkpoint = progress ? checkpointLines(progress).flatMap((text) => wrap(text, width - 2)) : []
  // Title, status, tokens and revert lines, the checkpoint, the rule and the footer: the stages get the rest.
  const bodyHeight = Math.max(1, height - 6 - checkpoint.length)
  const maxScroll = Math.max(0, (progress?.stages.length ?? 0) - bodyHeight)
  const offset = Math.min(scroll, maxScroll)

  useInput((input, key) => {
    if (help) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (input === 'r' || key.escape) return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (key.return && progress?.state === 'finished') return onReport(id)
    if (input === 'j' || key.downArrow) return setScroll(Math.min(offset + 1, maxScroll))
    if (input === 'k' || key.upArrow) return setScroll(Math.max(0, offset - 1))
  })

  if (help) return <KeyHelp screen="progress" width={width} height={height} hide={onSettings ? [] : ['s']} onClose={() => setHelp(false)} />

  if (!progress) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <Text color={TONE.bad} wrap="wrap">{state.error ?? `run ${id} can't be read`}</Text>
        <Footer width={width} left={<Text color={MUTED}>r history · ? help · q quit</Text>} />
      </Box>
    )
  }

  const line = runLine(progress, now)
  const lineGlyph = line.tone === 'accent' ? STAGE_GLYPH.running : TONE_GLYPH[line.tone]
  const tokens = tokensLine(progress.budget, usage?.gaps ?? [], usage && !done ? now - usage.at : undefined)
  const title = `ReviewKit · ${progress.run.subject} · ${runLevelText(progress.run)}`
  const right = `run ${progress.run.id}`

  const stageWidth = Math.max(...progress.stages.map((s) => s.stage.length)) + 1
  const rows: Row[] = progress.stages.map((stage) => {
    const time = stageElapsed(stage, now)
    return {
      key: stage.stage,
      node: (
        <Text>
          <Text color={colour(STAGE_TONE[stage.state])}>{`  ${STAGE_GLYPH[stage.state]} `}</Text>
          <Text bold={stage.state === 'running'}>{stage.stage.padEnd(stageWidth)}</Text>
          {width >= 80 ? <Text color={colour(STAGE_TONE[stage.state])}>{stage.state.padEnd(8)}</Text> : null}
          <Text color={MUTED}>{time.padStart(7)}  </Text>
          <Text color={stage.state === 'failed' ? TONE.bad : MUTED}>{stageDetail(stage)}</Text>
        </Text>
      ),
    }
  })

  const footer = state.error
    ? <Text color={TONE.bad}>{state.error}</Text>
    : <Text color={MUTED}>{keysLine(progress.state === 'finished' ? HELP.progressDone : HELP.progress, width, onSettings ? [] : ['s'])}</Text>

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0} justifyContent="space-between">
        <Text bold wrap="truncate-end">{truncate(title, Math.max(1, width - right.length - 2))}</Text>
        <Text color={MUTED}>{width >= 50 ? right : ''}</Text>
      </Box>
      <Box height={1} width={width} flexShrink={0}>
        <Text bold color={colour(line.tone)} wrap="truncate-end">{lineGlyph} {line.text}</Text>
      </Box>
      <Box height={1} width={width} flexShrink={0}>
        <Text wrap="truncate-end"><Text bold>{'Tokens  '}</Text><Text color={colour(tokens.tone)}>{tokens.text}</Text></Text>
      </Box>
      <Box height={1} width={width} flexShrink={0}>
        <Text wrap="truncate-end"><Text bold>{'Revert  '}</Text><Text color={colour(REVERT_TONE[progress.revert.state])}>{progress.revert.state}</Text><Text color={MUTED}>{` · ${progress.revert.text}`}</Text></Text>
      </Box>
      {checkpoint.map((text, i) => (
        <Box key={`checkpoint:${i}`} height={1} width={width} flexShrink={0}>
          <Text color={TONE.warn} bold={i === 0} wrap="truncate-end">{`${i === 0 ? TONE_GLYPH.warn : ' '} ${text}`}</Text>
        </Box>
      ))}
      <Rule width={width} />
      <Viewport rows={rows} focus={[offset, Math.min(rows.length - 1, offset + bodyHeight - 1)]} height={bodyHeight} width={width} />
      <Footer width={width} left={footer} />
    </Box>
  )
}
