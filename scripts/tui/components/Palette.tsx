/**
 * The command palette (ctrl-p or `:` on any screen): type to filter, ↑/↓ to
 * pick, enter runs, esc closes. Its commands are the same handlers the keys
 * call, so it adds no way to change anything the keys don't already have. A
 * command that can't run now is listed with its reason and does nothing.
 */
import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import { truncate } from '../model'
import { C, MUTED } from '../theme'
import { Pane, PANE_X, PANE_Y } from './Pane'
import { edited } from './input'

export interface Command {
  id: string
  label: string
  /** The key that does the same from the screen, shown on the right. */
  key?: string
  /** Why it can't run now; undefined when it can. */
  reason?: string
  run?: () => void
}

/** Commands whose words all occur in the label, in any order, case-insensitive; the label's start ranks first. */
export function filterCommands(commands: Command[], query: string): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return commands
  return commands
    .filter((command) => words.every((word) => command.label.toLowerCase().includes(word)))
    .sort((a, b) => Number(!a.label.toLowerCase().startsWith(words[0])) - Number(!b.label.toLowerCase().startsWith(words[0])))
}

export function Palette({ commands, width, height, onClose }: { commands: Command[]; width: number; height: number; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const shown = filterCommands(commands, query)
  const at = Math.min(cursor, Math.max(0, shown.length - 1))
  const [note, setNote] = useState<string>()

  useInput((input, key) => {
    setNote(undefined)
    if (key.escape) return onClose()
    if (key.downArrow || (key.ctrl && input === 'n')) return setCursor(Math.min(at + 1, shown.length - 1))
    if (key.upArrow || (key.ctrl && input === 'p')) return setCursor(Math.max(at - 1, 0))
    if (key.return) {
      const command = shown[at]
      if (!command) return
      if (command.reason || !command.run) return setNote(command.reason ?? 'nothing to run')
      onClose()
      return command.run()
    }
    const next = edited(query, input, key)
    if (next !== undefined) { setQuery(next); setCursor(0) }
  })

  const paneWidth = Math.min(width, Math.max(36, Math.min(72, width - 4)))
  const paneHeight = Math.min(height, Math.max(6, Math.min(shown.length + 4 + PANE_Y, height)))
  const inner = paneWidth - PANE_X
  const listRoom = Math.max(1, paneHeight - PANE_Y - 2)
  const top = Math.max(0, Math.min(at - listRoom + 1, shown.length - listRoom))
  return (
    <Box width={width} height={height} flexDirection="column" alignItems="center">
      <Pane title="Commands" width={paneWidth} height={paneHeight} focused boxed>
        <Text wrap="truncate-end"><Text color={C.accent}>› </Text>{query}<Text inverse> </Text>{!query ? <Text color={MUTED}> type to filter</Text> : null}</Text>
        <Text color={C.border}>{'─'.repeat(inner)}</Text>
        {shown.length ? shown.slice(top, top + listRoom).map((command, i) => {
          const selected = top + i === at
          // A long reason gives way to the label: it takes at most half the row.
          const right = command.reason ? `(${truncate(command.reason, Math.max(8, Math.floor(inner / 2) - 2))})` : command.key ?? ''
          const label = truncate(command.label, Math.max(4, inner - right.length - 3))
          return (
            <Box key={command.id} width={inner} height={1} justifyContent="space-between" backgroundColor={selected ? C.selectedBg : undefined}>
              <Text wrap="truncate-end" color={selected ? C.selectedFg : command.reason ? MUTED : undefined} bold={selected}>{selected ? '› ' : '  '}{label}</Text>
              <Text color={selected ? C.selectedFg : MUTED} wrap="truncate-end">{truncate(right, Math.max(0, inner - label.length - 3))}</Text>
            </Box>
          )
        }) : <Text color={MUTED}>No command matches.</Text>}
        {note ? <Text color={C.tone.warn} wrap="truncate-end">{note}</Text> : null}
      </Pane>
    </Box>
  )
}
