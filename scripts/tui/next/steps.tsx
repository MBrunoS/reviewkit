/**
 * The cards of the Read and Test steps, as lines: a file of the reading guide
 * (where it is, how much changed, why you should look), and a manual check (its
 * starting state, steps and what should happen, with the result so far).
 */
import type { ReactNode } from 'react'
import { Box, Text } from 'ink'
import { guideEntries, lineOf, wrap, type Review } from '../model'
import { C, CHECK_GLYPH, MUTED, TONE } from '../theme'
import { Badge } from '../components/Pane'
import { riskTone } from '../theme'
import type { ManualCheck } from '../../review/manual-checklist'
import type { TestingCase } from '../../review/testing-report'

export interface Line { key: string; node: ReactNode }

const LABEL = 10

export type GuideEntry = ReturnType<typeof guideEntries>[number]

/** The id a reading-guide file is marked read by. */
export const readKey = (entry: Pick<GuideEntry, 'group' | 'path'>): string => `${entry.group}:${entry.path}`

const labelled = (label: string, text: string, inner: number, key: string, color?: string): Line[] =>
  wrap(text, inner - LABEL).map((part, i) => ({
    key: `${key}:${i}`,
    node: <Text><Text color={MUTED}>{(i ? '' : label).padEnd(LABEL)}</Text><Text color={color}>{part}</Text></Text>,
  }))

const gap = (key: string): Line => ({ key: `gap:${key}`, node: <Text> </Text> })

/** A file of the reading guide as a card. */
export function readCardLines(entry: GuideEntry, inner: number, read: boolean): Line[] {
  const lines: Line[] = [{
    key: 'head',
    node: (
      <Box justifyContent="space-between" width={inner}>
        <Text color={entry.group === 'Read closely' ? TONE.warn : C.accent} bold wrap="truncate-end">{entry.group}</Text>
        <Text color={read ? TONE.good : MUTED}>{read ? '✓ read' : 'not read yet'}</Text>
      </Box>
    ),
  }]
  wrap(`${entry.path}:${lineOf(entry.line)}`, inner).forEach((text, i) => lines.push({ key: `path:${i}`, node: <Text bold>{text}</Text> }))
  lines.push(gap('c'), ...labelled('Changed', `${entry.changed} line${entry.changed === 1 ? '' : 's'}${entry.removed ? ' removed' : ''} (${entry.kind}${entry.at === 'base' ? ', at the base' : ''})`, inner, 'changed'))
  if (entry.why) lines.push(gap('w'), ...labelled('Why', entry.why, inner, 'why'))
  entry.evidence.forEach((text, i) => lines.push(...(i === 0 ? [gap('e')] : []), ...labelled(i === 0 ? 'Evidence' : '', text, inner, `ev:${i}`)))
  return lines
}

const STATUS_WORD = { pass: 'passed', fail: 'failed', skip: 'skipped', pending: 'not checked yet' } as const

/** The cases of a QA review that a manual check covers, for the line "Covers". */
function covers(check: ManualCheck, review: Review): TestingCase[] {
  return (review.testing?.cases ?? []).filter((item) => item.manualCheck === check.id)
}

/** A manual check as a card: what to set up, what to do, what should happen, and the result so far. */
export function checkCardLines(check: ManualCheck, review: Review, inner: number): Line[] {
  const status = check.result?.status ?? 'pending'
  const tone = status === 'pass' ? TONE.good : status === 'fail' ? TONE.bad : MUTED
  const lines: Line[] = [{
    key: 'head',
    node: (
      <Box justifyContent="space-between" width={inner}>
        <Text wrap="truncate-end"><Badge tone={riskTone(check.risk)}>{check.risk}</Badge>{` ${check.id} · ${check.kind}`}</Text>
        <Text color={tone}>{`${CHECK_GLYPH[status]} ${STATUS_WORD[status]}`.trim()}</Text>
      </Box>
    ),
  }]
  wrap(check.title, inner).forEach((text, i) => lines.push({ key: `title:${i}`, node: <Text bold>{text}</Text> }))
  lines.push(gap('s'), ...labelled('Start', check.startingState, inner, 'start'))
  lines.push(gap('t'))
  check.steps.forEach((step, i) => lines.push(...labelled(i === 0 ? 'Steps' : '', `${i + 1}. ${step}`, inner, `step:${i}`)))
  lines.push(gap('x'), ...labelled('Expect', check.expected, inner, 'expected', TONE.good))
  if ('steps' in check.breakCondition) {
    lines.push(gap('b'), ...labelled('Break it', check.breakCondition.steps.join(' → '), inner, 'break'), ...labelled('Then', check.breakCondition.expected, inner, 'then'))
  }
  for (const item of covers(check, review)) lines.push(gap(`c:${item.id}`), ...labelled('Covers', `${item.title} (${item.risk})`, inner, `case:${item.id}`))
  if (check.result?.notes) lines.push(gap('r'), ...labelled('You wrote', check.result.notes, inner, 'notes'))
  return lines
}

/** A QA review that has cases but no manual check: what each case showed, read-only. */
export function casesCardLines(review: Review, inner: number, outcome: (item: TestingCase) => string): Line[] {
  const lines: Line[] = [{ key: 'head', node: <Text bold>What was tried</Text> }]
  for (const item of review.testing?.cases ?? []) {
    lines.push(gap(item.id))
    wrap(`${item.risk}  ${item.title}`, inner).forEach((text, i) => lines.push({ key: `c:${item.id}:${i}`, node: <Text bold={i === 0}>{text}</Text> }))
    lines.push(...labelled('Result', outcome(item), inner, `o:${item.id}`))
  }
  return lines
}
