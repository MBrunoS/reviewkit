import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { C, MUTED } from '../theme'
import { Pane, PANE_X, PANE_Y } from './Pane'
import { Shell, shellBody, useShell } from './Shell'
import { Viewport, type Row } from './Viewport'

/** The screens, as `?` names them. */
export type HelpScreen = 'home' | 'history' | 'report' | 'progress' | 'start' | 'settings'

export const SCREEN_NAMES: Record<HelpScreen, string> = {
  home: 'Home',
  history: 'History',
  report: 'Report',
  progress: 'Run progress',
  start: 'Start a review',
  settings: 'Settings and doctor',
}

/**
 * The footer's reminder of the keys, per screen and tab, most useful first.
 * `keysLine` adds `? help · q quit`, which every footer keeps, and drops from
 * the end what doesn't fit the width.
 */
export const HELP = {
  home: ['j/k move', 'enter open', '1-5 jump', 'tab sidebar', 'ctrl-p commands', 'n new review', 's settings'],
  findings: ['j/k move', 'enter details', 'y copy', 'Y copy all', 'f file', 'd dismiss', 'e editor', '/ filter', 'ctrl-p commands', 'r history', 's settings', 'esc back'],
  other: ['j/k move', 'enter details', '1-3 tabs', 'e editor', '/ filter', 'ctrl-p commands', 'r history', 's settings', 'esc back'],
  picker: ['j/k move', 'enter open', 'n new review', 's settings', '/ filter', 'esc back'],
  progress: ['r history', 'j/k scroll', 's settings', 'esc back', 'updates every second'],
  progressDone: ['enter open the report', 'r history', 's settings', 'esc back'],
  settings: ['j/k scroll', 'h/l switch', 'c check again', 'tab sidebar', 'r history', 'esc back'],
  // esc back before the step's own keys, so a narrow footer keeps it with `? help · q quit`.
  start: ['j/k move', 'enter choose', 'esc back', 'x remove', 'c command'],
  startCommand: ['c or esc back', 'j/k scroll'],
  startDone: ['enter follow its progress', 'j/k scroll'],
  startFailed: ['enter or esc back to the options', 'j/k scroll'],
} as const satisfies Record<string, readonly string[]>

const ALWAYS = ['? help', 'q quit']

/**
 * A footer's keys at `width`: `keys` without the ones in `hide` (by key: `s`, `n`,
 * `esc`, …), then `? help · q quit`; what doesn't fit goes, from the end of `keys`.
 */
export function keysLine(keys: readonly string[], width: number, hide: readonly string[] = []): string {
  return keysFit(keys, width, hide).join(' · ')
}

/** keysLine's entries, before they are joined: the status bar draws each key in the accent. */
export function keysFit(keys: readonly string[], width: number, hide: readonly string[] = []): string[] {
  const shown = keys.filter((entry) => !hide.includes(entry.split(' ')[0]))
  const line = () => [...shown, ...ALWAYS].join(' · ')
  while (shown.length && line().length > width) shown.pop()
  return [...shown, ...ALWAYS]
}

interface Key {
  keys: string
  does: string
  on: readonly HelpScreen[]
}

const ALL: readonly HelpScreen[] = ['home', 'history', 'report', 'progress', 'start', 'settings']

/** Every key, and the screens it works on. The keys that work everywhere come last. */
export const KEYS: readonly Key[] = [
  { keys: 'j / k, ↓ / ↑', does: 'move', on: ['home', 'history', 'report', 'start'] },
  { keys: 'enter, space', does: 'open the selected entry; 1-5 open the first five', on: ['home'] },
  { keys: 'j / k, ↓ / ↑', does: 'scroll', on: ['progress', 'settings'] },
  { keys: 'g / G, PgUp / PgDn', does: 'first, last, half a page', on: ['report', 'settings'] },
  { keys: 'enter, space', does: 'open the run: its report once finished, else its progress', on: ['history'] },
  { keys: 'enter, space', does: 'the selected row\'s details: the pane beside the list, or in place when narrow', on: ['report'] },
  { keys: 'enter', does: 'open the report once the run finishes', on: ['progress'] },
  { keys: 'enter, space', does: 'choose', on: ['start'] },
  { keys: '1-3, [ / ]', does: 'switch tabs (also in the sidebar)', on: ['report'] },
  { keys: 'h / l', does: 'the list or the details pane; switch tabs when narrow', on: ['report'] },
  { keys: 'y', does: 'copy the selected finding as Markdown', on: ['report'] },
  { keys: 'Y', does: 'copy every finding as Markdown', on: ['report'] },
  { keys: 'h / l, 1-2', does: 'switch between Settings and Doctor (also in the sidebar; tab too when there is none)', on: ['settings'] },
  { keys: '/', does: 'filter the rows; enter keeps it, esc clears it', on: ['history', 'report'] },
  { keys: 'e', does: 'open path:line in $VISUAL or $EDITOR', on: ['report'] },
  { keys: 'f', does: 'finding file: record that you filed it, and where', on: ['report'] },
  { keys: 'd', does: 'finding dismiss: contradicted, decided or not worth it', on: ['report'] },
  { keys: 'n', does: 'start a new review', on: ['home', 'history'] },
  { keys: 'c', does: 'show the whole command', on: ['start'] },
  { keys: 'x', does: 'remove the last exclude', on: ['start'] },
  { keys: 'c', does: 'run the doctor again', on: ['settings'] },
  { keys: 'r', does: 'history: every run here, finished or still going', on: ['home', 'report', 'progress', 'settings'] },
  { keys: 's', does: 'settings and doctor, read-only', on: ['home', 'history', 'report', 'progress'] },
  { keys: 'esc', does: 'clear the filter, else back to the report or run progress you came from', on: ['history'] },
  { keys: 'esc', does: 'clear the filter, else back to the list, else fold the row, else back', on: ['report'] },
  { keys: 'esc', does: 'back to history', on: ['progress'] },
  { keys: 'esc', does: 'back a step; from the first, history', on: ['start'] },
  { keys: 'esc', does: 'back to the screen you opened it from', on: ['settings'] },
  { keys: 'ctrl-p, :', does: 'the command palette: type to filter, enter runs, esc closes', on: ALL },
  { keys: 'tab, shift-tab', does: 'move between the sidebar and the panes', on: ['home', 'history', 'report', 'progress', 'settings'] },
  { keys: '?', does: 'this help; esc or ? closes it', on: ALL },
  { keys: 'q, Ctrl-C', does: 'quit; a review goes on without it', on: ALL },
]

/** The keys of one screen, but those in `hide`, then the CLI commands behind it. */
export function helpRows(width: number, screen: HelpScreen, hide: readonly string[] = []): Row[] {
  const keys = KEYS.filter((key) => key.on.includes(screen) && !hide.includes(key.keys))
  const keyWidth = Math.max(...keys.map(({ keys: k }) => k.length)) + 2
  const cli: Partial<Record<HelpScreen, [string, string]>> = {
    report: ['  The same decisions from a shell: reviewkit finding file|dismiss <run> <id>', '  Shell: reviewkit finding file|dismiss'],
    history: ['  The same list from a shell: reviewkit status', '  Shell: reviewkit status'],
    progress: ['  The same from a shell: reviewkit status <run>', '  Shell: reviewkit status <run>'],
    settings: ['  The same from a shell: reviewkit settings, reviewkit doctor', '  Shell: reviewkit settings, doctor'],
  }
  const shell = cli[screen]
  return [
    { key: 'title', node: <Text bold>{`Keys: ${SCREEN_NAMES[screen]}`}</Text> },
    ...keys.map(({ keys: k, does }) => ({ key: `k:${k}:${does}`, node: <Text><Text bold color={C.accent}>{`  ${k}`.padEnd(keyWidth + 2)}</Text>{does}</Text> })),
    ...(shell ? [{ key: 'blank', node: <Text> </Text> }, { key: 'cli', node: <Text color={MUTED}>{width >= 70 ? shell[0] : shell[1]}</Text> }] : []),
  ]
}

/**
 * `?` on any screen: its keys, full screen, scrolled with j/k. esc, ?, q or
 * enter closes it; the screen underneath keeps its state.
 */
export function KeyHelp({ screen, width, height, onClose, hide }: {
  screen: HelpScreen
  width: number
  height: number
  onClose: () => void
  /** Keys that don't work here now (`s` without settings, `n` where no review can start). */
  hide?: readonly string[]
}) {
  const { active, hasNav } = useShell()
  const [top, setTop] = useState(0)
  const body = shellBody(width, height, hasNav)
  const paneWidth = Math.min(body.width, 96)
  // Without a sidebar (a narrow terminal) tab has nothing to move to.
  const rows = helpRows(paneWidth - PANE_X, screen, hasNav ? hide : [...(hide ?? []), 'tab, shift-tab']).slice(1)
  const bodyHeight = Math.max(1, body.height - PANE_Y)
  const last = Math.max(0, rows.length - bodyHeight)
  const at = Math.min(top, last)
  useInput((input, key) => {
    if (key.escape || input === '?' || input === 'q' || key.return) return onClose()
    if (input === 'j' || key.downArrow) return setTop(Math.min(at + 1, last))
    if (input === 'k' || key.upArrow) return setTop(Math.max(0, at - 1))
  }, { isActive: active })
  return (
    <Shell width={width} height={height} crumb={`${SCREEN_NAMES[screen].toLowerCase()}  ›  keys`} mode="HELP" keys={[...(last ? ['j/k scroll'] : []), 'esc close']}>
      <Box width={body.width} height={body.height} justifyContent="center">
        <Pane title={`Keys: ${SCREEN_NAMES[screen]}`} width={paneWidth} height={body.height} focused>
          <Viewport rows={rows} focus={[at, Math.min(rows.length - 1, at + bodyHeight - 1)]} height={bodyHeight} width={paneWidth - PANE_X} />
        </Pane>
      </Box>
    </Shell>
  )
}
