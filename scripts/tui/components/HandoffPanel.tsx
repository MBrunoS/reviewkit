/**
 * The hand-off panel: what H is doing for a run, over the screen's body. H
 * used to ask in the status bar and say the rest in a toast that went away,
 * so a preparation that took minutes, or failed, showed nothing. This shows
 * where it stands, read again each second while it is open: starting,
 * preparing (with the time it has taken and the last lines it printed), ready
 * (the Prepared environment: URLs, test logins, how to reach each check), or
 * failed (why, and the last lines). It holds no state: useRunCommands opens
 * it, reads the status and takes its keys.
 */
import { Text } from 'ink'
import type { HandoffStatus } from '../source'
import { wrap, type Tone } from '../model'
import { duration } from '../progress'
import { C, MUTED, STAGE_GLYPH, TONE, TONE_GLYPH } from '../theme'
import { Pane, PANE_Y } from './Pane'
import { Viewport, type Row } from './Viewport'

/** Where the panel says the preparation stands: HandoffStatus's, plus `starting`, between the y and the launcher's first record. */
export type HandoffPhase = 'starting' | HandoffStatus['state']

export interface HandoffView {
  id: string
  phase: HandoffPhase
  status: HandoffStatus
  /** Why it failed when the TUI's own start of it did (the launcher refused), in place of the record's. */
  error?: string
}

/** A run's phase from its status and what the TUI knows: it asked for a start at `since` and is waiting on it, or the start failed with `error`. */
export function phaseOf(status: HandoffStatus, { since, error }: { since?: number; error?: string } = {}): HandoffPhase {
  if (error) return 'failed'
  if (since === undefined) return status.state
  // A record from before the y is the last preparation's: the new one hasn't written its own yet.
  const started = status.startedAt ? Date.parse(status.startedAt) : NaN
  return !Number.isNaN(started) && started >= since - 2000 ? status.state : 'starting'
}

/** The phase's word at the pane's right end. */
const WORD: Record<HandoffPhase, string> = { starting: 'starting', preparing: 'preparing', ready: 'ready', failed: 'failed', none: 'not running' }

/** The keys the panel takes in each phase, for the status bar. */
export function handoffHint(phase: HandoffPhase): string {
  if (phase === 'starting' || phase === 'preparing') return 'esc close: it goes on · ↑/↓ scroll'
  if (phase === 'ready') return 'h stop the app · c copy · ↑/↓ scroll · esc close'
  if (phase === 'failed') return 'h try again · c copy · ↑/↓ scroll · esc close'
  return 'h prepare it · esc close'
}

interface Line { text: string; tone?: Tone | 'info' | 'muted'; bold?: boolean }

/** The ms between two ISO times, or from one to `now`. */
const since = (from: string | undefined, to: string | undefined, now: number): number | undefined => {
  const start = from ? Date.parse(from) : NaN
  const end = to ? Date.parse(to) : now
  return Number.isNaN(start) || Number.isNaN(end) ? undefined : end - start
}

/** The panel's lines at `width` columns, `now` for the time a preparation has taken. */
export function handoffLines(view: HandoffView, width: number, now = Date.now()): Line[] {
  const { status, phase } = view
  const lines: Line[] = []
  const say = (text: string, tone?: Line['tone'], bold?: boolean) => { for (const part of wrap(text, width)) lines.push({ text: part, ...(tone ? { tone } : {}), ...(bold ? { bold } : {}) }) }
  const gap = () => lines.push({ text: '' })
  const output = () => {
    gap()
    lines.push({ text: 'Last output', bold: true })
    if (!status.log.length) return lines.push({ text: 'nothing yet', tone: 'muted' })
    for (const line of status.log) say(line, 'muted')
  }
  const took = since(status.startedAt, phase === 'preparing' ? undefined : status.endedAt, now)
  if (phase === 'starting') {
    say(`${STAGE_GLYPH.running} Starting the preparation of run ${view.id}…`, 'info', true)
    say('It goes on if you close this or quit.', 'muted')
  } else if (phase === 'preparing') {
    say(`${STAGE_GLYPH.running} Preparing the app${took === undefined ? '' : ` · ${duration(took)}`}`, 'info', true)
    say('An agent session starts the app with test data, creates test logins and writes how to reach each check. It goes on if you close this or quit.', 'muted')
    output()
  } else if (phase === 'ready') {
    say(`${TONE_GLYPH.good} The app is ready${took === undefined ? '' : ` · prepared in ${duration(took)}`}`, 'good', true)
    say('It stays up until you stop it with h.', 'muted')
    if (status.reason) say(`${TONE_GLYPH.warn} The session said: ${status.reason}`, 'warn')
    gap()
    const environment = status.environment?.split('\n').filter((line, i) => i > 0 || !/^## /.test(line)).join('\n').trim()
    if (environment) for (const paragraph of environment.split('\n')) say(paragraph)
    else say('It wrote no Prepared environment section: see the checklist.', 'muted')
  } else if (phase === 'failed') {
    say(`${TONE_GLYPH.bad} The app was not prepared`, 'bad', true)
    say(view.error ?? status.reason ?? 'the preparation stopped without saying why')
    output()
  } else {
    say(`No app is running for run ${view.id}.`, undefined, true)
    say('h prepares it: an agent session starts the app with test data for the manual checks, and it stays up until you stop it.', 'muted')
  }
  return lines
}

/** The text `c` copies: the environment when ready, else what the panel says. */
export function handoffCopy(view: HandoffView, width = 100): string {
  if (view.phase === 'ready' && view.status.environment) return `${view.status.environment.trim()}\n`
  return `${handoffLines(view, width).map((line) => line.text).join('\n').trim()}\n`
}

const colourOf = (tone: Line['tone']): string | undefined => tone === 'muted' ? MUTED : tone === 'info' ? C.info : tone ? TONE[tone] : undefined

/** The panel, `width` by `height`, its lines from `top`. */
export function HandoffPanel({ view, width, height, top, now }: { view: HandoffView; width: number; height: number; top: number; now: number }) {
  const inner = Math.max(1, width - 4)
  const lines = handoffLines(view, inner, now)
  const room = Math.max(1, height - PANE_Y)
  const from = Math.max(0, Math.min(top, lines.length - room))
  const rows: Row[] = lines.slice(from).map((line, i) => ({ key: `l:${from + i}`, node: <Text color={colourOf(line.tone)} bold={line.bold}>{line.text || ' '}</Text> }))
  const more = lines.length > room ? ` · ${from + 1}-${Math.min(lines.length, from + room)}/${lines.length}` : ''
  return (
    <Pane title={`Hand-off · run ${view.id}`} right={`${WORD[view.phase]}${more}`} width={width} height={height} focused>
      <Viewport rows={rows} focus={[0, 0]} height={Math.min(room, Math.max(1, rows.length))} width={inner} />
    </Pane>
  )
}

/** How far the panel can scroll: its lines past the room it has. */
export function handoffMaxTop(view: HandoffView, width: number, height: number, now = Date.now()): number {
  return Math.max(0, handoffLines(view, Math.max(1, width - 4), now).length - Math.max(1, height - PANE_Y))
}
