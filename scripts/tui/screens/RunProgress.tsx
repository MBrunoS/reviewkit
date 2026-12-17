/**
 * Run progress (#124): a run still going, read from the state database every
 * second. The stage graph (runs.ts), the elapsed time, the input tokens
 * against the soft budget, the revert check, and a budget checkpoint when one
 * waits for the reviewer. It changes nothing: whatever runs the review (the
 * headless launcher), runs it, and this screen watches. Once the run finishes, enter opens its report.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { copiedMessage } from '../clipboard'
import { runLevelText } from '../history'
import { runState, safeText, truncate, waitsForYou, wrap } from '../model'
import {
  attemptsMs, checkpointLines, deliveredLines, duration, unclaimedLines, REVERT_TONE, runLine, settled, STAGE_TONE, stageDetail, stageElapsed, tokensLine,
  type RunProgress as Progress, type StageUsage, type Usage,
} from '../progress'
import { formatTokens } from '../../review/usage-format'
import type { ReviewSource } from '../source'
import { useRunCommands } from '../run-commands'
import { ACCENT, C, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Badge, badgeWidth, Pane, PANE_X, PANE_Y, type Tab } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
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
 * checks it. A budget checkpoint is answered by R when ReviewKit's launcher
 * stopped there (#161), else by whatever runs the review (see checkpointLines).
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

/** What the review screen keeps of the stages while another tab is open: the selected stage, and the last measurement. */
export interface StagesMemory { stage?: string; usage?: Usage & { at: number } }

export function RunProgress({ source, id, width, height, pollMs = POLL_MS, measureMs = MEASURE_MS, onPick, onBack = onPick, onSettings, strip, onTab, memory, onFinished, onGoing, onChanged, header, crumb, notice }: {
  source: ReviewSource
  id: string
  width: number
  height: number
  pollMs?: number
  measureMs?: number
  /** The review screen's whole tab strip: the report's tabs once the run is finished, then Stages, the last. */
  strip?: Tab[]
  onTab?: (index: number) => void
  memory?: StagesMemory
  /**
   * Called once when the run is found finished, so the review screen can load
   * its report. `watched`: this screen saw it still going first, so it
   * finished while you watched, not before you opened it.
   */
  onFinished?: (watched: boolean) => void
  /** Called when a read finds the run still going: from then on, its finishing is one you watched. */
  onGoing?: () => void
  /** After `x` or `F` changed the run: the review screen reads its target again. */
  onChanged?: () => void
  /** The header's right end in place of the run's state: a finished review's verdict, the same on every tab. */
  header?: { node?: ReactNode; width: number }
  /** Where you are, in place of the run's id: the report's, so the header is the same on every tab. */
  crumb?: string
  /** Said once when the screen opens: what the start wizard did with this run (#161). */
  notice?: Toast
  /** History (`r`). */
  onPick: () => void
  /** esc: the screen this one was opened from; history when there is none. */
  onBack?: () => void
  /** Opens settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const [toast, setShownToast] = useState<Toast | undefined>(() => notice && { ...notice, text: safeText(notice.text) })
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })
  const measured = useRef<number | null | undefined>(memory?.usage?.used)
  /** Set by the read that finds the run stopped, before React re-renders and clears the timers. */
  const stopped = useRef(false)
  const [state, setState] = useState(() => read(source, id, memory?.usage?.used))
  const [now, setNow] = useState(() => Date.now())
  const [usage, setShownUsage] = useState<Usage & { at: number } | undefined>(memory?.usage)
  const setUsage = (next: Usage & { at: number }) => { if (memory) memory.usage = next; setShownUsage(next) }
  /** The selected stage, by name, so it stays put as the stages move on. The first until you move. */
  const [picked, setShownPicked] = useState<string | undefined>(memory?.stage)
  const setPicked = (next: string) => { if (memory) memory.stage = next; setShownPicked(next) }
  const [help, setHelp] = useState(false)
  const progress = state.progress
  const done = progress ? settled(progress) : false
  const runCommands = useRunCommands({
    source, run: progress?.run, setToast, copy,
    // Read the run at once, so its new state shows without waiting for the next poll.
    onChanged: () => { stopped.current = false; setState(read(source, id, measured.current)); onChanged?.() },
  })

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
  // A finished run is measured once, for its tokens per stage (not again when its tab reopens); one still going, over and over.
  useEffect(() => {
    if (done && memory?.usage) return
    const abort = new AbortController()
    let busy = false
    let due = 0
    const measure = () => {
      if (busy || (stopped.current && !done) || Date.now() < due) return
      busy = true
      const started = Date.now()
      source.measure(id, abort.signal).then(
        (result) => {
          if (abort.signal.aborted || (stopped.current && !done)) return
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
    const timer = done ? undefined : setInterval(measure, Math.min(pollMs, measureMs))
    return () => {
      abort.abort()
      clearTimeout(first)
      if (timer) clearInterval(timer)
    }
  }, [source, id, pollMs, measureMs, done])

  // The review screen loads the report once the run is found finished: here, while watching, or on opening.
  // Whether this screen saw it going first: a read that found it neither finished nor cancelled.
  const sawGoing = useRef(false)
  if (progress && !settled(progress)) sawGoing.current = true
  useEffect(() => { if (progress && !settled(progress)) onGoing?.() }, [progress?.state])
  useEffect(() => { if (progress?.state === 'finished') onFinished?.(sawGoing.current) }, [progress?.state])

  const body = shellBody(width, height, hasNav)
  const stagesWidth = body.width
  const quiet = progress ? stalledFor(progress, now) : undefined
  const checkpoint = progress ? [
    ...unclaimedLines(progress),
    ...checkpointLines(progress),
    ...deliveredLines(progress),
    ...(quiet ? [`Nothing has happened for ${quiet}: whatever ran it may have stopped. F finishes it once its report is done; x cancels it, keeping its work.`] : []),
  ].flatMap((text) => wrap(text, stagesWidth - PANE_X - 2)) : []
  // Tall enough, the selected stage's state is a pane of its own under the stages.
  const split = body.height >= STAGE_PANE_FROM
  const stageHeight = split ? Math.max(6, Math.min(9, Math.floor(body.height * 0.3))) : 0
  const listHeight = body.height - stageHeight
  // The status, tokens and revert lines and the checkpoint go above the stages.
  const above = 6 + checkpoint.length
  const bodyHeight = Math.max(1, listHeight - PANE_Y - above)
  const stages = progress?.stages ?? []
  const stageCount = stages.length
  // Connectors between the stages when they all fit with them.
  const linked = stageCount * 2 - 1 <= bodyHeight
  const at = Math.max(0, stages.findIndex((s) => s.stage === picked))
  const pick = (i: number) => { const next = stages[Math.max(0, Math.min(i, stageCount - 1))]; if (next) setPicked(next.stage) }

  /** `c`: the selected stage as the pane under the stages has it. */
  const copyStage = () => {
    const stage = stages[at]
    if (!progress || !stage) return setToast({ text: 'Nothing to copy here: no stage yet.' })
    const now_ = Date.now()
    const text = `${title(stage.stage)} · run ${progress.run.id}\n${stageRows(stage, now_, usage?.stages?.[stage.stage], Boolean(usage)).map(([label, line]) => `  ${label}: ${line}`).join('\n')}\n`
    setToast({ text: copiedMessage(`the ${stage.stage} stage`, copy(text, `reviewkit-${progress.run.id}-${stage.stage}.txt`)), tone: 'good' })
  }
  /** `C`: every stage, a line each, under where the run is and its tokens. */
  const copyStages = () => {
    if (!progress) return setToast({ text: 'Nothing to copy here: the run can\'t be read.' })
    const now_ = Date.now()
    const tokens_ = tokensLine(progress.budget, usage?.gaps ?? [], usage && !done ? now_ - usage.at : undefined)
    const text = [
      `Run ${progress.run.id} · ${progress.run.subject} · ${runLevelText(progress.run)}`,
      runLine(progress, now_).text,
      `Tokens: ${tokens_.text}`,
      `Revert: ${progress.revert.state} · ${progress.revert.text}`,
      '',
      ...progress.stages.map((stage) => [
        `- ${title(stage.stage)}: ${stage.state}`,
        stageElapsed(stage, now_),
        usage?.stages?.[stage.stage]?.tokens ? `~${formatTokens(usage.stages[stage.stage].tokens)} input` : '',
        stageDetail(stage),
      ].filter(Boolean).join(' · ')),
    ].join('\n')
    setToast({ text: copiedMessage(`${progress.stages.length} stages`, copy(`${text}\n`, `reviewkit-${progress.run.id}-stages.txt`)), tone: 'good' })
  }

  useInput((input, key) => {
    if (help) return
    setToast(undefined)
    // A run command's confirmation takes the next key, before anything else.
    if (runCommands.handle(input, key)) return
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (input === 'c') return copyStage()
    if (input === 'C') return copyStages()
    if (key.escape) return hasNav ? focusNav() : onBack()
    if (input === 'r') return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (onTab && strip) {
      const last = strip.length - 1
      // Stages is the last tab: right wraps to the first, left goes to the one before.
      if (input === 'l' || key.rightArrow || input === ']') return onTab((last + 1) % strip.length)
      if (input === 'h' || key.leftArrow || input === '[') return onTab((last - 1 + strip.length) % strip.length)
      if (/^[1-9]$/.test(input) && Number(input) <= strip.length) return onTab(Number(input) - 1)
    }
    if (input === 'j' || key.downArrow) return pick(at + 1)
    if (input === 'k' || key.upArrow) return pick(at - 1)
    if (input === 'g' || key.home) return pick(0)
    if (input === 'G' || key.end) return pick(stageCount - 1)
  }, { isActive: active })

  const hide = [...(onSettings ? [] : ['s']), ...(progress && ['active', 'preparing', 'interrupted'].includes(progress.run.state) ? [] : ['x', 'F']), ...(progress?.run.drive && source.drive ? [] : ['R'])]
  if (help) return <KeyHelp screen="progress" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  if (!progress) {
    return (
      <Shell width={width} height={height} crumb={crumb ?? `review  ›  run ${id}`} mode="LIVE" keys={['←/→ tabs', 'r history']} hide={strip && strip.length > 1 ? [] : ['←/→']} statusLeft={state.error ? <Text color={TONE.bad}>{state.error}</Text> : undefined}>
        <Pane {...(strip && strip.length > 1 ? { tabs: strip, active: strip.length - 1 } : { title: 'Run' })} width={body.width} height={body.height}>
          <Text color={TONE.bad} wrap="wrap">{state.error ?? `run ${id} can't be read`}</Text>
        </Pane>
      </Shell>
    )
  }

  const line = runLine(progress, now)
  const lineGlyph = line.tone === 'accent' ? STAGE_GLYPH.running : TONE_GLYPH[line.tone]
  const tokens = tokensLine(progress.budget, usage?.gaps ?? [], usage && !done ? now - usage.at : undefined)

  const stagesInner = stagesWidth - PANE_X
  // The tokens line wraps under its label, always on two rows, so a new
  // measurement never moves the stages (and redraws them all).
  const tokenLines = twoRows(tokens.text, stagesInner - 8)
  const revertLines = twoRows(`${progress.revert.state} · ${progress.revert.text}`, stagesInner - 8)
  const stageWidth = Math.max(...progress.stages.map((s) => s.stage.length)) + 1
  // Each stage's input tokens, once measured, where there is room for the column.
  const spent = (stage: string) => { const n = usage?.stages?.[stage]?.tokens; return n ? `~${formatTokens(n)}` : '' }
  // The column is there from the first frame, so the first measurement fills it in rather than moving the rows.
  const tokenColumn = stagesInner >= 72
  const rows: Row[] = progress.stages.flatMap((stage, i) => {
    const time = stageElapsed(stage, now)
    const running = stage.state === 'running'
    const glyph = STAGE_GLYPH[stage.state]
    const here = i === at
    const filled = here && active
    const row: Row = {
      key: stage.stage,
      bg: filled ? C.selectedBg : undefined,
      fg: filled ? C.selectedFg : undefined,
      node: (
        <Text>
          <Text color={filled ? undefined : here ? ACCENT : undefined}>{here ? '› ' : '  '}</Text>
          <Text color={filled ? undefined : colour(STAGE_TONE[stage.state])} bold>{`${glyph} `}</Text>
          <Text bold={running || here} color={filled ? undefined : stage.state === 'pending' || stage.state === 'skipped' ? MUTED : undefined}>{title(stage.stage).padEnd(stageWidth)}</Text>
          {stagesInner >= 60 ? <Text color={filled ? undefined : colour(STAGE_TONE[stage.state])}>{stage.state.padEnd(8)}</Text> : null}
          <Text color={filled ? undefined : MUTED}>{time.padStart(7)}  </Text>
          {tokenColumn ? <Text color={filled ? undefined : MUTED}>{spent(stage.stage).padStart(7)}  </Text> : null}
          <Text color={filled ? undefined : stage.state === 'failed' ? TONE.bad : MUTED}>{stageDetail(stage)}</Text>
        </Text>
      ),
    }
    const done_ = stage.state === 'done'
    return linked && i < progress.stages.length - 1 ? [row, { key: `${stage.stage}:link`, node: <Text color={done_ ? TONE.good : C.border}>{'  │'}</Text> }] : [row]
  })

  // The selected stage, in full: under the stages where there is room.
  const selected = progress.stages[at]
  const about: Row[] = selected ? stageRows(selected, now, usage?.stages?.[selected.stage], Boolean(usage)).flatMap(([label, text, color], i) => wrap(text, Math.max(10, stagesInner - 10)).map((part, w) => ({
    key: `about:${i}:${w}`,
    node: <Text><Text color={MUTED}>{(w ? '' : label).padEnd(10)}</Text><Text color={color}>{part}</Text></Text>,
  }))) : []
  const focusRow = linked ? at * 2 : at

  const doneOf = `${progress.stages.filter((s) => s.state === 'done').length}/${progress.stages.length}`
  const stateWord = runState({ ...progress.run, state: progress.state, waitingFor: progress.waitingFor })
  const headerRight = header?.node ? header.node : width >= 70 ? <Badge tone={line.tone === 'accent' ? 'info' : line.tone}>{lineGlyph} {stateWord}</Badge> : undefined
  const headerRightWidth = header?.node ? header.width : width >= 70 ? badgeWidth(`x ${stateWord}`) : 0

  return (
    <Shell
      width={width}
      height={height}
      crumb={crumb ?? `review  ›  run ${progress.run.id} · ${progress.run.subject} · ${runLevelText(progress.run)}`}
      headerRight={headerRight}
      headerRightWidth={headerRightWidth}
      mode={runCommands.mode ?? (runCommands.asking ? 'CONFIRM' : done ? 'DONE' : 'LIVE')}
      keys={progress.state === 'finished' ? HELP.progressDone : HELP.progress}
      hide={hide}
      statusLeft={runCommands.prompt ?? (state.error ? <Text color={TONE.bad}>{state.error}</Text> : undefined)}
      toast={toast}
      typing={runCommands.asking}
      commands={[
        { id: 'copy-stage', label: 'Copy this stage', key: 'c', ...(selected ? {} : { reason: 'no stage yet' }), run: copyStage },
        { id: 'copy-stages', label: 'Copy every stage', key: 'C', run: copyStages },
        ...runCommands.commands,
        ...(strip ?? []).slice(0, -1).map((tab, i) => ({ id: `tab:${i}`, label: `Open ${tab.label.toLowerCase()}`, key: String(i + 1), run: () => onTab?.(i) })),
      ]}
    >
      {runCommands.panel ? runCommands.panel(body.width, body.height) : <Box flexDirection="column" width={body.width} height={body.height}>
        <Pane
          {...(strip && strip.length > 1
            ? { tabs: strip.map((tab, i) => (i === strip.length - 1 ? { label: tab.label, count: tab.count !== undefined ? `${tab.count} · ${doneOf}` : doneOf } : tab)), active: strip.length - 1 }
            : { title: `Stages · ${doneOf}` })}
          width={stagesWidth}
          height={listHeight}
          focused={active}
        >
          {(
            <>
              <Box height={1}><Text bold color={colour(line.tone)} wrap="truncate-end">{lineGlyph} {line.text}</Text></Box>
              {tokenLines.map((text, i) => <Box key={`tokens:${i}`} height={1}><Text wrap="truncate-end"><Text bold>{i ? '        ' : 'Tokens  '}</Text><Text color={colour(tokens.tone)}>{text}</Text></Text></Box>)}
              {revertLines.map((text, i) => {
                const state = progress.revert.state
                const head = i === 0 && text.startsWith(state)
                return <Box key={`revert:${i}`} height={1}><Text wrap="truncate-end"><Text bold>{i ? '        ' : 'Revert  '}</Text>{head ? <Text color={colour(REVERT_TONE[state])}>{state}</Text> : null}<Text color={MUTED}>{head ? text.slice(state.length) : text}</Text></Text></Box>
              })}
              {checkpoint.map((text, i) => <Box key={`checkpoint:${i}`} height={1}><Text color={TONE.warn} bold={i === 0} wrap="truncate-end">{`${i === 0 ? TONE_GLYPH.warn : ' '} ${text}`}</Text></Box>)}
              <Text> </Text>
            </>
          )}
          <Viewport rows={rows} focus={[focusRow, focusRow]} height={bodyHeight} width={stagesInner} />
        </Pane>
        {split && selected ? (
          <Pane title={title(selected.stage)} right={selected.state} width={stagesWidth} height={stageHeight}>
            <Viewport rows={about} focus={[0, 0]} height={stageHeight - PANE_Y} width={stagesInner} />
          </Pane>
        ) : null}
      </Box>}
    </Shell>
  )
}

/** `text` on exactly two rows of `width`, the second cut when it runs over: a line that keeps its place as it changes. */
function twoRows(text: string, width: number): [string, string] {
  const lines = wrap(text, Math.max(10, width))
  return [lines[0] ?? '', lines.length > 2 ? truncate(lines.slice(1).join(' '), Math.max(10, width)) : lines[1] ?? '']
}

/** The body's rows from which the selected stage gets a pane under the stages. */
const STAGE_PANE_FROM = 24

/** `2026-11-25T14:29:03.000Z` as `14:29:03`. */
const clock = (iso?: string) => (iso ? iso.slice(11, 19) : undefined)

/** What the pane under the stages says about one: label, text and its colour, a line each. */
function stageRows(stage: Progress['stages'][number], now: number, spent: StageUsage | undefined, measured: boolean): [string, string, string | undefined][] {
  const took = stageElapsed(stage, now)
  const rows: [string, string, string | undefined][] = [
    ['State', `${STAGE_GLYPH[stage.state]} ${stage.state}${stage.state === 'pending' ? (stage.ready ? ' · ready to begin' : stage.waitingOn.length ? ` · after ${stage.waitingOn.join(', ')}` : '') : ''}`, colour(STAGE_TONE[stage.state])],
  ]
  if (stage.startedAt) rows.push(['Started', `${clock(stage.startedAt)}${stage.endedAt ? `  ·  ended ${clock(stage.endedAt)}` : ''}`, undefined])
  if (took) rows.push([stage.state === 'running' ? 'Running' : 'Took', took, undefined])
  // A retry adds an attempt rather than replacing one (#152): every attempt's time, the failed ones too.
  const allAttempts = stage.attempts ? attemptsMs(stage.attempts, now) : null
  if (stage.attempts) rows.push(['Attempts', `${stage.attempts.count}${allAttempts === null ? '' : ` · ${duration(allAttempts)} in all${stage.attempts.runningSince ? ' so far' : ''}`}`, undefined])
  if (stage.scriptMs !== undefined) rows.push(['Scripts', `${duration(stage.scriptMs)} of it rendering, checking or reading usage`, MUTED])
  if (spent) rows.push(['Tokens', `~${formatTokens(spent.tokens)} input · ${spent.calls} call${spent.calls === 1 ? '' : 's'}`, undefined])
  else if (stage.state !== 'pending' && stage.state !== 'skipped') rows.push(['Tokens', measured ? 'none attributed to this stage in the host logs' : 'measuring…', MUTED])
  if (stage.model || spent?.models.length) rows.push(['Model', stage.model ?? spent!.models.join(', '), undefined])
  if (stage.inlineReason) rows.push(['Inline', stage.inlineReason, MUTED])
  if (stage.reason && (stage.state === 'skipped' || stage.state === 'failed')) rows.push([stage.state === 'failed' ? 'Failed' : 'Why', stage.reason, stage.state === 'failed' ? TONE.bad : MUTED])
  if (stage.note) rows.push(['Note', stage.note, MUTED])
  return rows
}

/** A stage's name as a label: `explain` → `Explain`. */
const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)

/** How long a run still going has sat with no stage running, from STALLED_AFTER_MS on; undefined before. */
function stalledFor(progress: Progress, now: number): string | undefined {
  // A run waiting for you isn't stalled: it says what it waits for instead.
  // A run nothing runs says so at once (unclaimedLines), not after two hours.
  if (progress.state !== 'active' || progress.unclaimed || progress.stages.some((s) => s.state === 'running') || waitsForYou({ ...progress.run, state: progress.state, waitingFor: progress.waitingFor, waitingReason: progress.waitingReason })) return undefined
  const last = Math.max(Date.parse(progress.createdAt), ...progress.stages.map((s) => Date.parse(s.endedAt ?? s.startedAt ?? '') || 0))
  return now - last >= STALLED_AFTER_MS ? duration(now - last) : undefined
}

/** A run with no stage running for this long is likely abandoned by its session. */
const STALLED_AFTER_MS = 2 * 60 * 60 * 1000
