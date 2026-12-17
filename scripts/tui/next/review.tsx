/**
 * One review in the new TUI: the stepper on top and the step you are on under
 * it. Findings shows one finding at a time, in full, in your order (risk, title,
 * What, Why, Where, Fix, Evidence). Understand shows the verdict and what the PR
 * does. The other steps are drawn in later stages of the redesign.
 */
import { useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { findingFate, findingLines, verdictOf, wrap, type MergedLike, type Review as ReviewData } from '../model'
import { findingKind } from '../../review/finding-text'
import type { OpenedTarget } from '../source'
import { C, MUTED, TONE, TONE_GLYPH } from '../theme'
import { columnOf } from './frame'
import { fateMark, stepBy, stepsOf, type StepName, type StepState } from './model'
import { Stepper } from './stepper'

/** What a finding stands at, in a word. */
export function stateText(finding: MergedLike): string {
  if (finding.decision?.status === 'filed') return 'filed'
  const fate = findingFate(finding)
  return fate === 'dismissed' ? 'dismissed' : fate === 'resolved' ? 'resolved' : 'undecided'
}

interface Line { key: string; node: ReactNode }

const LABEL = 10

/** A finding as lines of a card: kind and state, title, then What, Why, Where, Fix, Evidence, each wrapped to `inner`. */
export function findingCardLines(finding: MergedLike, inner: number): Line[] {
  const detail = finding.detail
  const lines: Line[] = []
  const state = stateText(finding)
  if (!detail) {
    lines.push({ key: 'rule', node: <Text bold>{finding.rule}</Text> })
    lines.push({ key: 'gone', node: <Text color={MUTED}>This finding's details can't be read: its run kept no review.json.</Text> })
    return lines
  }
  const kind = findingKind(detail)
  const tint = detail.category === 'Blocker' ? TONE.bad : detail.category === 'Should fix' ? TONE.warn : C.info
  lines.push({
    key: 'kind',
    node: (
      <Box justifyContent="space-between" width={inner}>
        <Text color={tint} bold wrap="truncate-end">{kind}</Text>
        <Text color={MUTED}>{state === 'filed' || state === 'dismissed' ? `${fateMark(finding)} ${state}` : state}</Text>
      </Box>
    ),
  })
  wrap(detail.title ?? detail.rule, inner).forEach((text, i) => lines.push({ key: `title:${i}`, node: <Text bold>{text}</Text> }))
  for (const { label, text } of findingLines(detail)) {
    lines.push({ key: `gap:${label}`, node: <Text> </Text> })
    wrap(text, inner - LABEL).forEach((part, i) => lines.push({
      key: `${label}:${i}`,
      node: <Text><Text color={MUTED}>{(i ? '' : label).padEnd(LABEL)}</Text><Text color={label === 'Fix' ? TONE.good : undefined}>{part}</Text></Text>,
    }))
  }
  return lines
}

/** The one-line row of dots for the findings: decided, here, still to do. Empty when they would not fit. */
export function dots(findings: MergedLike[], at: number, room: number): string {
  if (findings.length * 2 > room) return ''
  return findings.map((finding, i) => (i === at ? '●' : fateMark(finding) || '○')).join(' ')
}

function understandLines(review: ReviewData, inner: number): Line[] {
  const verdict = verdictOf(review)
  const lines: Line[] = [{ key: 'verdict', node: <Text color={TONE[verdict.tone]} bold>{`${TONE_GLYPH[verdict.tone]} ${verdict.text}`}</Text> }]
  if (review.summary?.length) {
    lines.push({ key: 'gap0', node: <Text> </Text> }, { key: 'does', node: <Text bold>What this PR does</Text> })
    review.summary.forEach((point, n) => wrap(point, inner - 2).forEach((text, i) => lines.push({ key: `s:${n}:${i}`, node: <Text>{i ? '  ' : '• '}{text}</Text> })))
  }
  return lines
}

export function Review({ target, findings, step, index, visited, status, width, height, active, onStep, onIndex, onPicker, onBack, onHelp, onNote }: {
  target: OpenedTarget
  /** The findings in walk order (model.ts walkOrder), read once by App. */
  findings: MergedLike[]
  step: StepName
  /** The finding on screen, an index into `findings`. */
  index: number
  visited: ReadonlySet<StepName>
  /** A run still going on this target, in words, when no report has been read. */
  status?: string
  width: number
  height: number
  active: boolean
  onStep: (step: StepName) => void
  onIndex: (index: number) => void
  onPicker: () => void
  onBack: () => void
  onHelp: () => void
  onNote: (text: string) => void
}) {
  const { exit } = useApp()
  const column = columnOf(width)
  const inner = column.width - 4
  const [scroll, setScroll] = useState(0)
  const steps: StepState[] = stepsOf(target, step, visited)
  const at = Math.min(index, Math.max(0, findings.length - 1))
  const finding = findings[at]
  const review = target.latest?.review

  const lines: Line[] = step === 'Findings'
    ? (finding ? findingCardLines(finding, inner) : [{ key: 'none', node: <Text color={MUTED}>No findings to go through.</Text> }])
    : step === 'Understand' && review
      ? understandLines(review, inner)
      : status && !review
        ? [{ key: 'running', node: <Text bold>{status}</Text> }, { key: 'gap', node: <Text> </Text> }, { key: 'hint', node: <Text color={MUTED}>The report opens here when the run finishes.</Text> }]
        : [{ key: 'later', node: <Text color={MUTED}>This step is drawn in a later stage of the redesign. tab goes to the next step.</Text> }]

  // Rows: the stepper, a blank, the counter; the card takes the rest but one row for what comes next.
  const withCounter = step === 'Findings' && findings.length > 0
  const available = Math.max(3, height - 2 - (withCounter ? 3 : 1))
  // As tall as the finding needs, but never under 12 rows, so the card does not jump from one finding to the next.
  const cardRows = Math.min(available, Math.max(lines.length + 2, 12))
  const room = cardRows - 2
  const last = Math.max(0, lines.length - room)
  const top = Math.min(scroll, last)
  const more = lines.length > room
  const shown = lines.slice(top, top + (more && top < last ? room - 1 : room))

  const move = (to: number) => { setScroll(0); onIndex(Math.max(0, Math.min(findings.length - 1, to))) }
  const go = (name: StepName | undefined) => { if (name) { setScroll(0); onStep(name) } }

  useInput((input, key) => {
    if (key.escape) return onBack()
    if (input === 'q') return exit()
    if (input === '?') return onHelp()
    if (input === '/') return findings.length ? onPicker() : onNote('This review has no findings.')
    if (key.tab) return go(stepBy(steps, step, key.shift ? -1 : 1))
    if (/^[1-9]$/.test(input) && steps[Number(input) - 1]) return go(steps[Number(input) - 1].name)
    if (input === 'j' || key.downArrow) return setScroll(Math.min(top + 1, last))
    if (input === 'k' || key.upArrow) return setScroll(Math.max(0, top - 1))
    if (step === 'Findings' && (input === 'l' || key.rightArrow)) return move(at + 1)
    if (step === 'Findings' && (input === 'h' || key.leftArrow)) return move(at - 1)
  }, { isActive: active })

  const next = findings[at + 1]
  const row = dots(findings, at, column.width - 18)
  return (
    <Box flexDirection="column" width={width}>
      <Stepper steps={steps} width={width} />
      <Text> </Text>
      {withCounter ? (
        <Box paddingLeft={column.left} width={width}>
          <Box width={column.width} justifyContent="space-between">
            <Text bold>{`Finding ${at + 1} of ${findings.length}`}</Text>
            <Text color={C.accent}>{row}</Text>
          </Box>
        </Box>
      ) : null}
      <Box paddingLeft={column.left} width={width}>
        <Box borderStyle="round" borderColor={C.borderFocus} width={column.width} height={cardRows} paddingX={1} flexDirection="column" overflow="hidden">
          {shown.map((line) => <Box key={line.key} flexShrink={0}>{line.node}</Box>)}
          {more && top < last ? <Text color={MUTED}>↓ more · ↑/↓ scroll</Text> : null}
        </Box>
      </Box>
      {withCounter && next ? (
        <Box paddingLeft={column.left} width={width}><Text color={MUTED} wrap="truncate-end">{`Up next  ${next.detail?.title ?? next.rule}`}</Text></Box>
      ) : null}
    </Box>
  )
}
