/**
 * The ⚙ in the header: a short menu of the places that are not a review
 * (Settings, Doctor, the keys). `,` opens it from anywhere that is not typing.
 */
import { Box, Text, useInput } from 'ink'
import { C, MUTED, PLAIN } from '../theme'
import { columnOf } from './frame'
import { Hit } from './mouse'

export interface GearItem { id: string; label: string; key?: string; note?: string; disabled?: string }

export function GearMenu({ items, at, onMove, onPick, onClose, width }: {
  items: GearItem[]
  at: number
  onMove: (to: number) => void
  onPick: (item: GearItem) => void
  onClose: () => void
  width: number
}) {
  useInput((input, key) => {
    if (key.escape || input === ',') return onClose()
    if (input === 'j' || key.downArrow) return onMove(Math.min(items.length - 1, at + 1))
    if (input === 'k' || key.upArrow) return onMove(Math.max(0, at - 1))
    if (key.return || input === ' ') return onPick(items[at]!)
    const direct = items.find((item) => item.key === input && !key.ctrl && !key.meta)
    if (direct) return onPick(direct)
  })
  const column = columnOf(width)
  const inner = Math.min(column.width, 54)
  return (
    <Box flexDirection="column" paddingLeft={column.left} width={width}>
      <Text bold>⚙  Settings and tools</Text>
      <Text> </Text>
      <Box flexDirection="column" borderStyle="round" borderColor={C.borderFocus} width={inner} paddingX={1}>
        {items.map((item, i) => {
          const selected = i === at
          return (
            <Box key={item.id} width={inner - 4}>
              <Hit fill onClick={() => { onMove(i); onPick(item) }}>
                <Text wrap="truncate-end" backgroundColor={selected && !PLAIN ? C.selectedBg : undefined} color={item.disabled ? MUTED : selected ? C.selectedFg : undefined} bold={selected}>
                  {selected ? '› ' : '  '}{item.label}
                  {item.key ? <Text color={selected ? C.selectedMuted : C.accent}>{`  ${item.key}`}</Text> : null}
                  <Text color={selected ? C.selectedMuted : MUTED}>{`  ${item.disabled ?? item.note ?? ''}`}</Text>
                </Text>
              </Hit>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}
