import { Text } from 'ink'
import { MUTED } from '../theme'
import type { Row } from './Viewport'

/** The footer's reminder of the keys, per tab. */
export const HELP = {
  findings: 'j/k move · enter expand · e editor · f file · d dismiss · / filter · ? help · q quit',
  other: 'j/k move · enter expand · e editor · / filter · tab switch · ? help · q quit',
  picker: 'j/k move · enter open · n new review · / filter · esc back · q quit',
  progress: 'j/k scroll · r runs · q quit · updates every second',
  progressDone: 'enter open the report · r runs · q quit',
} as const

export const KEYS: readonly (readonly [string, string])[] = [
  ['j / k, ↓ / ↑', 'move'],
  ['g / G, PgUp / PgDn', 'first, last, half a page'],
  ['enter, space', 'expand or fold the selected row'],
  ['tab, h / l, 1-3', 'switch tabs'],
  ['/', 'filter the rows; enter keeps it, esc clears it'],
  ['e', 'open path:line in $VISUAL or $EDITOR'],
  ['f', 'finding file: record that you filed it, and where'],
  ['d', 'finding dismiss: contradicted, decided or not worth it'],
  ['r', 'pick another run, finished or still going'],
  ['n', 'in the run list: start a new review'],
  ['?', 'this help'],
  ['q, Ctrl-C', 'quit'],
]

export function helpRows(width: number): Row[] {
  const keyWidth = Math.max(...KEYS.map(([key]) => key.length)) + 2
  return [
    ...KEYS.map(([key, does]) => ({ key: `k:${key}`, node: <Text><Text bold>{`  ${key}`.padEnd(keyWidth + 2)}</Text>{does}</Text> })),
    { key: 'blank', node: <Text> </Text> },
    { key: 'cli', node: <Text color={MUTED}>{width >= 70 ? '  The same decisions from a shell: reviewkit finding file|dismiss <run> <id>' : '  Shell: reviewkit finding file|dismiss'}</Text> },
  ]
}
