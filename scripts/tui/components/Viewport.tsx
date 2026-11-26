import { useRef, type ReactNode } from 'react'
import { Box, Text } from 'ink'

/** One terminal row. Anything longer than the width is cut, so the row count is exact. */
export interface Row {
  key: string
  node: ReactNode
  /** A fill across the whole row: the selected row's bar. */
  bg?: string
  /** The row's own foreground, which its text without a colour of its own takes: the one that reads on `bg`. */
  fg?: string
}

/**
 * The first row to show so that rows `focus[0]..focus[1]` stay on screen,
 * scrolling as little as possible from `previous`. When the focus is taller
 * than the screen, its first row wins.
 */
export function scrollOffset(previous: number, focus: readonly [number, number], height: number, total: number): number {
  let offset = previous
  const [start, end] = focus
  if (end >= offset + height) offset = end - height + 1
  if (start < offset) offset = start
  return Math.max(0, Math.min(offset, Math.max(0, total - height)))
}

/** A window of `height` rows that keeps the focused rows visible. */
export function Viewport({ rows, focus, height, width }: { rows: Row[]; focus: readonly [number, number]; height: number; width: number }) {
  const offset = useRef(0)
  offset.current = scrollOffset(offset.current, focus, height, rows.length)
  const visible = rows.slice(offset.current, offset.current + height)
  return (
    <Box flexDirection="column" height={height} flexShrink={0} overflow="hidden">
      {visible.map((row) => (
        <Box key={row.key} height={1} width={width} flexShrink={0} overflow="hidden" backgroundColor={row.bg}>
          <Text wrap="truncate-end" color={row.fg}>{row.node}</Text>
        </Box>
      ))}
    </Box>
  )
}

