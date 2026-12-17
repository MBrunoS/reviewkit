/**
 * The stepper: where you are in a review and what is left, on one row. The
 * step you are on is filled; ✓ marks the ones you have been through. Every step
 * is a place you may go to; none is required.
 */
import { Box, Text } from 'ink'
import { C, MUTED, PLAIN, TONE } from '../theme'
import type { StepState } from './model'
import { columnOf } from './frame'
import { Hit } from './mouse'

/** The row's text pieces at `room` columns: separators and counts shrink before a step is dropped. */
export function stepLabels(steps: StepState[], room: number): { label: string; step: StepState }[] {
  const make = (counts: boolean) => steps.map((step) => ({ step, label: ` ${step.mark} ${step.name}${counts && step.count ? ` ${step.count}` : ''} ` }))
  for (const counts of [true, false]) {
    const labels = make(counts)
    const total = labels.reduce((sum, one) => sum + one.label.length, 0)
    if (total + 5 * (labels.length - 1) <= room) return labels
    if (total + (labels.length - 1) <= room) return labels
  }
  return make(false)
}

export function Stepper({ steps, width }: { steps: StepState[]; width: number }) {
  const column = columnOf(width)
  const labels = stepLabels(steps, column.width)
  const total = labels.reduce((sum, one) => sum + one.label.length, 0)
  const rule = total + 5 * (labels.length - 1) <= column.width ? ' ─── ' : ' '
  return (
    <Box width={width} paddingLeft={column.left} flexShrink={0}>
      {labels.map(({ label, step }, i) => (
        <Box key={step.name} flexShrink={0}>
          {i ? <Text color={C.border}>{rule}</Text> : null}
          {/* A step is the number key of its place in the row. */}
          <Hit keys={String(i + 1)}>
            {step.mark === '●'
              ? (PLAIN ? <Text bold>{`[${label.trim()}]`}</Text> : <Text backgroundColor={C.accent} color={C.onAccent} bold>{label}</Text>)
              : <Text color={step.mark === '✓' ? TONE.good : MUTED}>{label}</Text>}
          </Hit>
        </Box>
      ))}
    </Box>
  )
}
