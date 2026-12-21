/** A line being typed, with its cursor shown as a block over the character it sits on. */
import { Text } from 'ink'
import { lineView, type Line } from './input'

/** For inside a <Text>: `width` is the room it has, so a long line scrolls with its cursor. */
export function Caret({ line, width }: { line: Line; width?: number }) {
  const view = lineView(line, width)
  return <>{view.before}<Text inverse>{view.under}</Text>{view.after}</>
}
