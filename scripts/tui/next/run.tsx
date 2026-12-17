/**
 * The running screen: one run still going, read from the state database
 * every second. It is a body, not a screen of its own: NextApp polls the run,
 * owns the run commands (x cancel, r run or resume it, f finish it, h prepare
 * to test) and draws this in the frame. Nothing here changes a run.
 */
import { Box, Text } from 'ink'
import { runState, safeText, truncate, waitsForYou, wrap } from '../model'
import { deliveredLines, duration, REVERT_TONE, runLine, STAGE_TONE, stageDetail, stageElapsed, tokensLine, type RunProgress } from '../progress'
import { runLevelText } from '../history'
import { C, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { columnOf } from './frame'

/** How often the running screen reads its run again. */
export const POLL_MS = 1000

/** A run with no stage running for this long is likely abandoned by its session. */
const STALLED_AFTER_MS = 2 * 60 * 60 * 1000

/** How long a run still going has sat with no stage running, from STALLED_AFTER_MS on; undefined before. */
export function stalledFor(progress: RunProgress, now: number): string | undefined {
  // A run waiting for you isn't stalled: it says what it waits for instead. A run nothing runs says so at once, not after two hours.
  if (progress.state !== 'active' || progress.unclaimed || progress.stages.some((s) => s.state === 'running') || waitsForYou({ ...progress.run, state: progress.state, waitingFor: progress.waitingFor, waitingReason: progress.waitingReason })) return undefined
  const last = Math.max(Date.parse(progress.createdAt), ...progress.stages.map((s) => Date.parse(s.endedAt ?? s.startedAt ?? '') || 0))
  return now - last >= STALLED_AFTER_MS ? duration(now - last) : undefined
}

/** What to do about a run that cannot go on by itself, in this screen's keys. */
export function runNotes(progress: RunProgress, now: number): string[] {
  const out: string[] = []
  const { run, budget } = progress
  if (progress.state === 'active' && progress.unclaimed) {
    out.push(progress.waitingFor === 'confirmation'
      ? 'This screen only follows a review. r confirms its estimate and runs it with your own Claude Code or Codex; x cancels it, keeping its work.'
      : 'This screen only follows a review. r runs it with your own Claude Code or Codex; x cancels it, keeping its work.')
  }
  if (budget.checkpoint || (progress.state === 'active' && progress.waitingFor === 'budget')) {
    const left = run.budget?.left ?? budget.optionalPending
    out.push(`Budget checkpoint: spent with optional work left${left.length ? ` (${left.join(', ')})` : ''}.`)
    out.push(run.drive === 'budget'
      ? 'r raises the budget and runs it on, or stops optional work and runs it to the report.'
      : `Continue with \`reviewkit budget ${run.id} --continue <tokens>\`, or stop optional work with \`reviewkit budget ${run.id} --finish\`.`)
  }
  out.push(...deliveredLines(progress))
  const quiet = stalledFor(progress, now)
  if (quiet) out.push(`Nothing has happened for ${quiet}: whatever ran it may have stopped. f finishes it once its report is done; x cancels it, keeping its work.`)
  return out
}

const colour = (tone: keyof typeof TONE | 'muted' | 'accent' | undefined): string | undefined => (tone === 'muted' ? MUTED : tone === 'accent' ? C.accent : tone ? TONE[tone] : undefined)
const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1)

export function RunBody({ progress, error, usage, now, width, height }: { progress?: RunProgress; error?: string; usage?: { gaps: string[]; at: number }; now: number; width: number; height: number }) {
  const column = columnOf(width)
  const inner = column.width
  if (!progress) {
    return <Box paddingLeft={column.left}><Text color={TONE.bad} wrap="wrap">{error ?? 'This run can\'t be read.'}</Text></Box>
  }
  const line = runLine(progress, now)
  const glyph = line.tone === 'accent' ? STAGE_GLYPH.running : TONE_GLYPH[line.tone]
  const tokens = tokensLine(progress.budget, usage?.gaps ?? [], usage ? Math.max(0, now - usage.at) : undefined)
  const head = wrap(line.text, inner - 2).slice(0, 2)
  const stages = progress.stages
  // The notes go as far as they can while three stages stay in view; a cut one ends in …
  const noteRoom = Math.max(0, height - (2 + head.length + 2 + 1) - 3)
  const all = runNotes(progress, now).flatMap((text) => wrap(text, inner - 2).map((line, j) => ({ line, first: j === 0 })))
  const notes = all.length > noteRoom ? [...all.slice(0, Math.max(0, noteRoom - 1)), ...(noteRoom ? [{ line: '…', first: false }] : [])] : all
  const done = stages.filter((stage) => stage.state === 'done').length
  // The rows left for the stages once the lines above them are drawn (the title, the status, tokens, revert, notes, a gap).
  const above = 2 + head.length + 2 + notes.length + 1
  const room = Math.max(1, height - above)
  const running = Math.max(0, stages.findIndex((stage) => stage.state === 'running'))
  const first = Math.max(0, Math.min(running - Math.floor(room / 2), stages.length - room))
  const nameWidth = Math.max(0, ...stages.map((stage) => stage.stage.length)) + 1
  const wide = inner >= 56
  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width} flexShrink={0}>
      <Text wrap="truncate-end"><Text bold>{progress.run.subject}</Text><Text color={MUTED}>{`  ${runLevelText(progress.run)} · ${runState({ ...progress.run, state: progress.state, waitingFor: progress.waitingFor })} · ${done}/${stages.length} stages`}</Text></Text>
      <Text> </Text>
      {head.map((text, i) => <Text key={i} bold color={colour(line.tone)}>{i ? '  ' : `${glyph} `}{text}</Text>)}
      <Text wrap="truncate-end"><Text bold>{'Tokens  '}</Text><Text color={colour(tokens.tone)}>{truncate(tokens.text, inner - 8)}</Text></Text>
      <Text wrap="truncate-end"><Text bold>{'Revert  '}</Text><Text color={colour(REVERT_TONE[progress.revert.state])}>{progress.revert.state}</Text><Text color={MUTED}>{truncate(` · ${progress.revert.text}`, Math.max(0, inner - 8 - progress.revert.state.length))}</Text></Text>
      {notes.map((note, i) => <Text key={`n${i}`} color={TONE.warn} bold={note.first} wrap="truncate-end">{`${note.first ? TONE_GLYPH.warn : ' '} ${note.line}`}</Text>)}
      <Text> </Text>
      {stages.slice(first, first + room).map((stage) => (
        <Text key={stage.stage} wrap="truncate-end">
          <Text color={colour(STAGE_TONE[stage.state])} bold>{`${STAGE_GLYPH[stage.state]} `}</Text>
          <Text bold={stage.state === 'running'} color={stage.state === 'pending' || stage.state === 'skipped' ? MUTED : undefined}>{title(stage.stage).padEnd(nameWidth)}</Text>
          {wide ? <Text color={colour(STAGE_TONE[stage.state])}>{stage.state.padEnd(8)}</Text> : null}
          <Text color={MUTED}>{stageElapsed(stage, now).padStart(7)}  </Text>
          <Text color={stage.state === 'failed' ? TONE.bad : MUTED}>{safeText(stageDetail(stage))}</Text>
        </Text>
      ))}
    </Box>
  )
}

