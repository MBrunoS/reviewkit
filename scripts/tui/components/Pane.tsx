/** The building blocks the hand-off panel and the badges are made of: a titled pane and a badge. */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import { truncate, type Tone } from '../model'
import { badgeFg, C, PLAIN } from '../theme'

/** Rows a Pane's chrome takes: its inner height is `height - PANE_Y`; its inner width is `width - 4` (a two-column gutter each side). */
export const PANE_Y = 2

/**
 * A titled column: no box, its title on the first row and a rule under it, so
 * panes are set apart by their gutters, not by lines. A focused pane's title
 * takes the accent and its rule is heavy (`━━━━`), so focus reads without
 * colour too. `right` goes at the right end of the title row.
 */
export function Pane({ title, right, width, height, focused, children }: {
  title?: string
  right?: string
  width: number
  height: number
  focused?: boolean
  children: ReactNode
}) {
  const inner = Math.max(1, width - 4)
  const side = right ? truncate(right, Math.max(0, Math.floor(inner / 3))) : ''
  const room = Math.max(1, inner - (side ? side.length + 2 : 0))
  const label = truncate(title ?? '', room)
  return (
    <Box flexDirection="column" width={width} height={height} flexShrink={0} paddingX={2}>
      <Box height={1} width={inner} flexShrink={0} justifyContent="space-between">
        <Text wrap="truncate-end"><Text color={focused ? C.accent : C.muted} bold={focused}>{label}</Text></Text>
        {side ? <Text color={C.muted}>{side}</Text> : null}
      </Box>
      <Box height={1} width={inner} flexShrink={0}>
        <Text>
          <Text color={focused ? C.accent : C.border}>{(focused ? '━' : '─').repeat(focused ? inner : 0)}</Text>
          <Text color={C.border}>{'─'.repeat(focused ? 0 : inner)}</Text>
        </Text>
      </Box>
      <Box flexDirection="column" width={inner} height={Math.max(1, height - PANE_Y)} overflow="hidden">
        {children}
      </Box>
    </Box>
  )
}

/** A short label on a tinted fill: a risk, a verdict, a state. With NO_COLOR it reads as `[label]`. */
export function Badge({ tone, children, bold }: { tone: Tone | 'neutral' | 'info'; children: ReactNode; bold?: boolean }) {
  if (PLAIN) return <Text>[{children}]</Text>
  return <Text backgroundColor={C.badgeBg[tone]} color={badgeFg(tone)} bold={bold}> {children} </Text>
}


