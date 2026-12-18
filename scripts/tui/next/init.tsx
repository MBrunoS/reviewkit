/**
 * The set-up screen (`i` in the inbox, or ⚙ › Set up this repository): what an
 * agent is about to do, then how to run it: start Claude Code or Codex here, or
 * copy the prompt (the choices `reviewkit init` asks, init.ts). Nothing is
 * written by this screen; the agent drafts the files and writes them only after
 * you approve, and nothing is committed.
 */
import { Box, Text, useInput } from 'ink'
import { initChoices, type Choice } from '../../review/init'
import type { Host } from '../../review/settings'
import { C, MUTED, PLAIN } from '../theme'
import { columnOf } from './frame'
import { Hit } from './mouse'

export type { Choice }

/** The files the agent drafts, as the screen lists them. */
const DRAFTS: readonly (readonly [string, string])[] = [
  ['.reviewkit/project.md', 'conventions, risk paths, how to run the app'],
  ['.reviewkit/config.json', 'which paths are tests, which are risky'],
  ['PR template', 'only if the repository has none'],
]

/** The answers to "how do you want to run it?": the agents on PATH, copy the prompt, and Not now (Cancel when updating). */
export function choicesFor(hosts: Host[], update: boolean): Choice[] {
  return initChoices(hosts).map((choice) => (choice.kind === 'cancel' ? { ...choice, label: update ? 'Cancel' : 'Not now' } : choice))
}

export function InitScreen({ choices, update, at, onMove, onPick, onClose, width, active }: {
  choices: Choice[]
  /** The files exist already: the agent proposes changes to them. */
  update: boolean
  at: number
  onMove: (to: number) => void
  onPick: (choice: Choice) => void
  onClose: () => void
  width: number
  active: boolean
}) {
  useInput((input, key) => {
    if (key.escape) return onClose()
    if (input === 'j' || key.downArrow) return onMove(Math.min(choices.length - 1, at + 1))
    if (input === 'k' || key.upArrow) return onMove(Math.max(0, at - 1))
    if (key.return || input === ' ') return onPick(choices[at]!)
    const digit = Number(input)
    if (Number.isInteger(digit) && digit >= 1 && digit <= choices.length) return onPick(choices[digit - 1]!)
  }, { isActive: active })
  const column = columnOf(width)
  const inner = column.width - 4
  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      <Text bold>{update ? 'Update the ReviewKit setup' : 'Set up ReviewKit for this repository'}</Text>
      <Text> </Text>
      <Box flexDirection="column" borderStyle="round" borderColor={C.borderFocus} width={column.width} paddingX={1}>
        <Text wrap="truncate-end">{update ? 'An agent reads the code again and proposes changes to what is there.' : 'An agent reads the code and drafts what a review should know about it.'}</Text>
        <Text wrap="truncate-end">You see every file before it is written. Nothing is committed.</Text>
        <Text> </Text>
        <Text color={MUTED}>{update ? 'It updates' : 'It drafts'}</Text>
        {DRAFTS.map(([name, note]) => (
          <Text key={name} wrap="truncate-end">{'  '}{name.padEnd(24)}<Text color={MUTED}>{note}</Text></Text>
        ))}
        <Text> </Text>
        {choices.map((choice, i) => {
          const selected = i === at
          return (
            <Box key={choice.label} width={inner}>
              <Hit fill onClick={() => { onMove(i); onPick(choice) }}>
                <Text wrap="truncate-end" backgroundColor={selected && !PLAIN ? C.selectedBg : undefined} color={selected ? C.selectedFg : undefined} bold={selected}>
                  {selected ? '› ' : '  '}{choice.label}
                </Text>
              </Hit>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}
