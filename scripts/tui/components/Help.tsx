import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { truncate } from '../model'
import { MUTED } from '../theme'
import { Footer, Rule } from './Chrome'
import { Viewport, type Row } from './Viewport'

/** The screens, as `?` names them. */
export type HelpScreen = 'history' | 'report' | 'progress' | 'start' | 'settings'

export const SCREEN_NAMES: Record<HelpScreen, string> = {
  history: 'History',
  report: 'Report',
  progress: 'Run progress',
  start: 'Start a review',
  settings: 'Settings and doctor',
}

/** The footer's reminder of the keys, per screen and tab. */
export const HELP = {
  findings: 'j/k move · enter expand · e editor · f file · d dismiss · / filter · r history · ? help · q quit',
  other: 'j/k move · enter expand · e editor · / filter · tab switch · r history · ? help · q quit',
  picker: 'j/k move · enter open · n new review · / filter · s settings · esc back · ? help · q quit',
  progress: 'j/k scroll · r history · s settings · ? help · q quit · updates every second',
  progressDone: 'enter open the report · r history · s settings · ? help · q quit',
  settings: 'j/k scroll · tab switch · c check again · r history · esc back · ? help · q quit',
} as const

/** A footer's keys without `s`, where settings can't open. */
export const withoutSettings = (keys: string, drop: boolean): string => (drop ? keys.replace(' · s settings', '') : keys)

interface Key {
  keys: string
  does: string
  on: readonly HelpScreen[]
}

const ALL: readonly HelpScreen[] = ['history', 'report', 'progress', 'start', 'settings']

/** Every key, and the screens it works on. The keys that work everywhere come last. */
export const KEYS: readonly Key[] = [
  { keys: 'j / k, ↓ / ↑', does: 'move', on: ['history', 'report', 'start'] },
  { keys: 'j / k, ↓ / ↑', does: 'scroll', on: ['progress', 'settings'] },
  { keys: 'g / G, PgUp / PgDn', does: 'first, last, half a page', on: ['report', 'settings'] },
  { keys: 'enter, space', does: 'open the run: its report once finished, else its progress', on: ['history'] },
  { keys: 'enter, space', does: 'expand or fold the selected row', on: ['report'] },
  { keys: 'enter', does: 'open the report once the run finishes', on: ['progress'] },
  { keys: 'enter, space', does: 'choose', on: ['start'] },
  { keys: 'tab, h / l, 1-3', does: 'switch tabs', on: ['report'] },
  { keys: 'tab, h / l, 1-2', does: 'switch between Settings and Doctor', on: ['settings'] },
  { keys: '/', does: 'filter the rows; enter keeps it, esc clears it', on: ['history', 'report'] },
  { keys: 'e', does: 'open path:line in $VISUAL or $EDITOR', on: ['report'] },
  { keys: 'f', does: 'finding file: record that you filed it, and where', on: ['report'] },
  { keys: 'd', does: 'finding dismiss: contradicted, decided or not worth it', on: ['report'] },
  { keys: 'n', does: 'start a new review', on: ['history'] },
  { keys: 'c', does: 'show the whole command', on: ['start'] },
  { keys: 'x', does: 'remove the last exclude', on: ['start'] },
  { keys: 'c', does: 'run the doctor again', on: ['settings'] },
  { keys: 'r', does: 'history: every run here, finished or still going', on: ['report', 'progress', 'settings'] },
  { keys: 's', does: 'settings and doctor, read-only', on: ['history', 'report', 'progress'] },
  { keys: 'esc', does: 'back: clear a filter, fold a row, or the screen before', on: ALL },
  { keys: '?', does: 'this help; esc or ? closes it', on: ALL },
  { keys: 'q, Ctrl-C', does: 'quit; a review goes on without it', on: ALL },
]

/** The keys of one screen, then the CLI commands behind it. */
export function helpRows(width: number, screen: HelpScreen): Row[] {
  const keys = KEYS.filter((key) => key.on.includes(screen))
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
    ...keys.map(({ keys: k, does }) => ({ key: `k:${k}:${does}`, node: <Text><Text bold>{`  ${k}`.padEnd(keyWidth + 2)}</Text>{does}</Text> })),
    ...(shell ? [{ key: 'blank', node: <Text> </Text> }, { key: 'cli', node: <Text color={MUTED}>{width >= 70 ? shell[0] : shell[1]}</Text> }] : []),
  ]
}

/**
 * `?` on any screen: its keys, full screen, scrolled with j/k. esc, ?, q or
 * enter closes it; the screen underneath keeps its state.
 */
export function KeyHelp({ screen, width, height, onClose }: { screen: HelpScreen; width: number; height: number; onClose: () => void }) {
  const [top, setTop] = useState(0)
  const rows = helpRows(width, screen)
  const bodyHeight = Math.max(1, height - 3)
  const last = Math.max(0, rows.length - bodyHeight)
  const at = Math.min(top, last)
  useInput((input, key) => {
    if (key.escape || input === '?' || input === 'q' || key.return) return onClose()
    if (input === 'j' || key.downArrow) return setTop(Math.min(at + 1, last))
    if (input === 'k' || key.upArrow) return setTop(Math.max(0, at - 1))
  })
  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box height={1} width={width} flexShrink={0}><Text bold wrap="truncate-end">{truncate(`ReviewKit · ${SCREEN_NAMES[screen]} · keys`, width)}</Text></Box>
      <Rule width={width} />
      <Viewport rows={rows} focus={[at, Math.min(rows.length - 1, at + bodyHeight - 1)]} height={bodyHeight} width={width} />
      <Footer width={width} left={<Text color={MUTED}>{last ? 'j/k scroll · ' : ''}esc or ? closes the help</Text>} />
    </Box>
  )
}
