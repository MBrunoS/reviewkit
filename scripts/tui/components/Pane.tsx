/** The building blocks inside the shell: a titled pane with a rounded border, a badge, and a mode chip. */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import type { Tone } from '../model'
import { badgeFg, C, PLAIN } from '../theme'

/** Columns and rows a Pane's border and padding take: its inner width is `width - PANE_X`, its inner height `height - PANE_Y`. */
export const PANE_X = 4
export const PANE_Y = 2

/**
 * A column with a rounded border and its title set in the top edge:
 * `╭─ Findings · 5 ──────╮`. The focused pane's border takes the accent.
 */
export function Pane({ title, width, height, focused, children }: {
  title?: string
  width: number
  height: number
  focused?: boolean
  children: ReactNode
}) {
  const color = focused ? C.borderFocus : C.border
  const label = title ? ` ${title.slice(0, Math.max(0, width - 6))} ` : ''
  const rest = Math.max(0, width - 3 - label.length)
  return (
    <Box flexDirection="column" width={width} height={height} flexShrink={0}>
      <Box height={1} width={width} flexShrink={0}>
        <Text color={color}>╭─</Text>
        <Text color={focused ? C.accent : C.muted} bold={focused}>{label}</Text>
        <Text color={color}>{'─'.repeat(rest)}╮</Text>
      </Box>
      <Box
        flexDirection="column"
        width={width}
        height={Math.max(1, height - 1)}
        borderStyle="round"
        borderTop={false}
        borderColor={color}
        paddingX={1}
      >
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

/** The width a Badge takes on screen for `label`. */
export const badgeWidth = (label: string): number => label.length + 2

/** The status bar's mode chip: BROWSE, FILTER, LIVE, … */
export function Chip({ children }: { children: ReactNode }) {
  if (PLAIN) return <Text bold>[{children}]</Text>
  return <Text backgroundColor={C.accent} color={C.onAccent} bold> {children} </Text>
}
