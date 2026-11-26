/** The building blocks inside the shell: a titled pane, a badge, and a mode chip. */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import { truncate, type Tone } from '../model'
import { badgeFg, C, PLAIN } from '../theme'

/**
 * Columns and rows a Pane's chrome takes: its inner width is `width - PANE_X`,
 * its inner height `height - PANE_Y`. The same for both kinds of pane: a section
 * has a two-column gutter each side, a title row and a rule; a boxed pane has a
 * border and one column of padding each side, and a border top and bottom.
 */
export const PANE_X = 4
export const PANE_Y = 2

/** A tab in a pane's header: its label, and a count after it when it has one. */
export interface Tab { label: string; count?: number | string }

/**
 * A titled column. By default a section: no box, its title on the first row and
 * a rule under it, so panes are set apart by their gutters, not by lines. The
 * focused pane's title takes the accent and its rule is heavy (`━━━━`), so
 * focus reads without colour too.
 *
 * With `tabs` the title row is a strip of tabs instead: the active one in bold,
 * the heavy rule under it alone, the way a web page draws tabs. A strip wider
 * than the pane shows the tabs around the active one, with `‹` and `›` where
 * more are. `right` goes at the right end of the title row (a filter).
 *
 * `boxed` draws a rounded border with the title in its top edge
 * (`╭─ Commands ──╮`): for what floats over the screen, the palette.
 */
export function Pane({ title, tabs, active = 0, right, width, height, focused, boxed, children }: {
  title?: string
  tabs?: Tab[]
  active?: number
  right?: string
  width: number
  height: number
  focused?: boolean
  boxed?: boolean
  children: ReactNode
}) {
  if (boxed) return <BoxedPane title={title} width={width} height={height} focused={focused}>{children}</BoxedPane>
  const inner = Math.max(1, width - PANE_X)
  const side = right ? truncate(right, Math.max(0, Math.floor(inner / 3))) : ''
  const room = Math.max(1, inner - (side ? side.length + 2 : 0))
  const strip = tabs?.length ? tabStrip(tabs, active, room) : undefined
  const label = strip ? '' : truncate(title ?? '', room)
  // Where the heavy rule runs: under the active tab; under the whole width for a focused pane without tabs.
  const [from, to] = strip ? strip.under : focused ? [0, inner] : [0, 0]
  const heavy = strip && focused ? C.accent : strip ? C.muted : C.accent
  return (
    <Box flexDirection="column" width={width} height={height} flexShrink={0} paddingX={2}>
      <Box height={1} width={inner} flexShrink={0} justifyContent="space-between">
        <Text wrap="truncate-end">
          {strip
            ? strip.parts.map((part, i) => (
              <Text key={i} color={part.active ? (focused ? C.accent : undefined) : C.muted} bold={part.active}>{part.text}</Text>
            ))
            : <Text color={focused ? C.accent : C.muted} bold={focused}>{label}</Text>}
        </Text>
        {side ? <Text color={C.muted}>{side}</Text> : null}
      </Box>
      <Box height={1} width={inner} flexShrink={0}>
        <Text>
          <Text color={C.border}>{'─'.repeat(from)}</Text>
          <Text color={heavy}>{'━'.repeat(Math.max(0, to - from))}</Text>
          <Text color={C.border}>{'─'.repeat(Math.max(0, inner - to))}</Text>
        </Text>
      </Box>
      <Box flexDirection="column" width={inner} height={Math.max(1, height - PANE_Y)} overflow="hidden">
        {children}
      </Box>
    </Box>
  )
}

/** The gap between two tabs. */
const TAB_GAP = '   '

/**
 * The tabs that fit in `width` columns, the active one always among them, and
 * the columns of the active one (for the heavy rule under it).
 */
export function tabStrip(tabs: Tab[], active: number, width: number): { parts: { text: string; active: boolean }[]; under: [number, number] } {
  const text = (tab: Tab) => `${tab.label}${tab.count !== undefined ? ` ${tab.count}` : ''}`
  const at = Math.max(0, Math.min(active, tabs.length - 1))
  let first = at
  let last = at
  const span = (a: number, b: number) => tabs.slice(a, b + 1).reduce((n, tab) => n + text(tab).length, 0) + (b - a) * TAB_GAP.length + (a > 0 ? 2 : 0) + (b < tabs.length - 1 ? 2 : 0)
  // Grow the window one tab at a time, after the active one first, while it fits.
  for (let grew = true; grew;) {
    grew = false
    if (last + 1 < tabs.length && span(first, last + 1) <= width) { last++; grew = true }
    if (first > 0 && span(first - 1, last) <= width) { first--; grew = true }
  }
  const parts: { text: string; active: boolean }[] = []
  let column = 0
  let under: [number, number] = [0, 0]
  const push = (part: string, isActive = false) => { parts.push({ text: part, active: isActive }); column += part.length }
  if (first > 0) push('‹ ')
  for (let i = first; i <= last; i++) {
    if (i > first) push(TAB_GAP)
    const label = i === at ? truncate(text(tabs[i]), Math.max(1, width - column - (last < tabs.length - 1 ? 2 : 0))) : text(tabs[i])
    if (i === at) under = [column, column + label.length]
    push(label, i === at)
  }
  if (last < tabs.length - 1) push(' ›')
  return { parts, under }
}

function BoxedPane({ title, width, height, focused, children }: { title?: string; width: number; height: number; focused?: boolean; children: ReactNode }) {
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

/**
 * A blank row between two rows, drawn with half blocks so a fill above or
 * below it reaches halfway into it: a one-row selection reads as a pill about
 * two rows tall (`▄▄▄` over it, `▀▀▀` under it). Blank with NO_COLOR, where
 * there are no fills.
 */
export function HalfRow({ width, above, below }: { width: number; above?: string; below?: string }) {
  if (PLAIN || (!above && !below) || width <= 0) return <Text> </Text>
  if (above) return <Text color={above} backgroundColor={below}>{'▀'.repeat(width)}</Text>
  return <Text color={below}>{'▄'.repeat(width)}</Text>
}
