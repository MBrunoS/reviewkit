/**
 * One review in the new TUI: the stepper on top and the step you are on under
 * it. Findings shows one finding at a time, in full, in your order (risk, title,
 * What, Why, Where, Fix, Evidence) with the buttons to act on it: dismiss it,
 * queue an issue or a PR comment for the Send step, undo. Understand opens with
 * where to spend your attention. The other steps arrive in later stages.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { findingFate, findingLines, guideEntries, handoff, lineOf, mergedTitle, truncate, verdictOf, wrap, type MergedLike, type Review as ReviewData } from '../model'
import { findingKind, locationOf, locationText } from '../../review/finding-text'
import type { OpenedTarget } from '../source'
import { Badge } from '../components/Pane'
import { editLine, lineOf as typedOf, type Line as TypedLine } from '../components/input'
import { Caret } from '../components/Caret'
import { C, MUTED, PLAIN, riskTone, TONE, TONE_GLYPH } from '../theme'
import { Button, COLUMN, columnOf } from './frame'
import { DISMISS_KINDS, fateMark, keyOf, stepBy, stepsOf, type StepName, type StepState } from './model'
import type { QueueEntry } from './queue'
import { Stepper } from './stepper'
import { casesCardLines, checkCardLines, readCardLines, readKey } from './steps'
import type { ManualCheck } from '../../review/manual-checklist'

/** What a finding stands at, in a word. */
export function stateText(finding: MergedLike): string {
  if (finding.decision?.status === 'filed') return 'filed'
  const fate = findingFate(finding)
  return fate === 'dismissed' ? 'dismissed' : fate === 'resolved' ? 'resolved' : 'undecided'
}

interface Line { key: string; node: ReactNode }

const LABEL = 10

/** What is queued for a finding, in words: "queued: PR comment · issue". */
export function queuedText(queued: readonly QueueEntry[]): string {
  const kinds = queued.map((entry) => (entry.kind === 'post' ? 'PR comment' : 'issue'))
  return kinds.length ? `◆ queued: ${kinds.join(' · ')}` : ''
}

/** A finding as lines of a card: kind and state, title, then What, Why, Where, Fix, Evidence, each wrapped to `inner`. */
export function findingCardLines(finding: MergedLike, inner: number, queued: readonly QueueEntry[] = []): Line[] {
  const detail = finding.detail
  const lines: Line[] = []
  const state = stateText(finding)
  const queue = queuedText(queued)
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
        <Text color={queue ? C.accent : MUTED} wrap="truncate-end">{queue || (state === 'filed' || state === 'dismissed' ? `${fateMark(finding)} ${state}` : state)}</Text>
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

/** The one-line row of dots for the findings: decided, queued, here, still to do. Empty when they would not fit. */
export function dots(findings: MergedLike[], at: number, room: number, queued: ReadonlySet<string> = new Set()): string {
  if (findings.length * 2 > room) return ''
  return findings.map((finding, i) => (i === at ? '●' : fateMark(finding) || (queued.has(keyOf(finding)) ? '◆' : '○'))).join(' ')
}

/** The three findings most worth your time: the first of the walk order that are still open. */
export function attention(findings: MergedLike[]): MergedLike[] {
  const open = findings.filter((finding) => findingFate(finding) === 'open')
  return (open.length ? open : findings).slice(0, 3)
}

function understandLines(review: ReviewData, findings: MergedLike[], inner: number): Line[] {
  const verdict = verdictOf(review)
  const lines: Line[] = [{ key: 'verdict', node: <Text color={TONE[verdict.tone]} bold>{`${TONE_GLYPH[verdict.tone]} ${verdict.text}`}</Text> }]
  const top = attention(findings)
  if (top.length) {
    lines.push({ key: 'gap-a', node: <Text> </Text> }, { key: 'attention', node: <Text bold>Where to spend your attention</Text> })
    top.forEach((finding, n) => {
      const risk = finding.detail?.risk
      const where = finding.detail ? locationText(locationOf(finding.detail)) : ''
      lines.push({
        key: `a:${n}`,
        node: (
          <Text wrap="truncate-end">
            {`${n + 1}  `}{risk ? <Badge tone={riskTone(risk)}>{risk}</Badge> : null}{` ${truncate(mergedTitle(finding), Math.max(10, inner - 8 - where.length))}`}
            {where ? <Text color={MUTED}>{`  ${where}`}</Text> : null}
          </Text>
        ),
      })
    })
  }
  if (review.summary?.length) {
    lines.push({ key: 'gap0', node: <Text> </Text> }, { key: 'does', node: <Text bold>What this PR does</Text> })
    review.summary.forEach((point, n) => wrap(point, inner - 2).forEach((text, i) => lines.push({ key: `s:${n}:${i}`, node: <Text>{i ? '  ' : '• '}{text}</Text> })))
  }
  return lines
}

/** What a finding in the open list beside the card looks like: its place, risk, mark and title. */
function ListRow({ finding, current, width, queued }: { finding: MergedLike; current: boolean; width: number; queued: boolean }) {
  const risk = finding.detail?.risk
  const mark = fateMark(finding) || (queued ? '◆' : ' ')
  return (
    <Box width={width} flexShrink={0}>
      <Text wrap="truncate-end" backgroundColor={current && !PLAIN ? C.selectedBg : undefined} color={current ? C.selectedFg : fateMark(finding) === '◌' ? MUTED : undefined} bold={current}>
        {current ? '› ' : '  '}{risk ? <Badge tone={riskTone(risk)}>{risk}</Badge> : ' '}{` ${mark} ${truncate(mergedTitle(finding), Math.max(4, width - 8))}`}
      </Text>
    </Box>
  )
}

/** The width of the list beside the card, and the least terminal width that has room for both. */
export const DRAWER = 34
export const DRAWER_MIN = DRAWER + 2 + COLUMN + 2

/** A prompt: it names the finding or check it was opened on, so a refresh that reorders the list can't change what it acts on. */
type Mode =
  | { name: 'kind'; on: string }
  | { name: 'reason'; on: string; kind: (typeof DISMISS_KINDS)[number]; line: TypedLine }
  | { name: 'undo'; on: string }
  | { name: 'result'; on: string; status: 'pass' | 'fail' | 'skip'; line: TypedLine }
  | { name: 'end' }

/** The steps that show one item at a time, and where you are in each. */
export type Positions = Record<'Findings' | 'Read' | 'Test', number>

const RESULTS = {
  y: { status: 'pass', ask: 'What you saw (optional)', required: false },
  x: { status: 'fail', ask: 'What you saw (required)', required: true },
  s: { status: 'skip', ask: 'Why you skipped it (optional)', required: false },
} as const

export function Review({ target, findings, step, positions, visited, status, width, height, active, busy, queue, drawer, readDone, send, sendRows, onPrompt, onStep, onPosition, onPicker, onBack, onHelp, onNote, actions }: {
  target: OpenedTarget
  /** The findings in walk order (model.ts walkOrder), read once by App. */
  findings: MergedLike[]
  step: StepName
  /** Where you are in Findings, Read and Test: an index into each list. */
  positions: Positions
  visited: ReadonlySet<StepName>
  /** A run still going on this target, in words, when no report has been read. */
  status?: string
  width: number
  height: number
  active: boolean
  /** A decision is being recorded: only q works until it is done. */
  busy: boolean
  /** What is queued for the Send step on this target. */
  queue: readonly QueueEntry[]
  /** Whether the list of findings is open beside the card. */
  drawer: boolean
  /** The reading-guide files marked read this session (steps.tsx readKey). */
  readDone: ReadonlySet<string>
  /** The Send step's body, built by the screen that sends. */
  send: ReactNode
  /** How many rows that body takes. */
  sendRows: number
  /** Tells the screen when a prompt is open, so its hints can say what the keys do now. */
  onPrompt: (open: boolean) => void
  onStep: (step: StepName) => void
  onPosition: (step: keyof Positions, index: number) => void
  onPicker: () => void
  onBack: () => void
  onHelp: () => void
  onNote: (text: string) => void
  actions: {
    dismiss: (finding: MergedLike, kind: string, reason: string | undefined) => void
    reopen: (finding: MergedLike) => void
    /** Queue (or take out of the queue) a PR comment or an issue for this finding. */
    queue: (finding: MergedLike, kind: 'post' | 'issue') => void
    unqueue: (finding: MergedLike) => void
    copy: (finding: MergedLike) => void
    editor: (at: { path: string; line: number } | undefined) => void
    drawer: () => void
    /** Mark a reading-guide file read, or unmark it. */
    read: (key: string) => void
    /** Record a manual check's result. */
    check: (check: ManualCheck, status: 'pass' | 'fail' | 'skip', note: string | undefined) => void
    /** Prepare the app to test by hand (`h` on Test): asks first, and shows its panel. */
    handoff: () => void
    /** Copy the prompt that hands this review to your own agent (`a`). */
    agent: () => void
  openAgent: () => void
    /** This review's runs, newest first (`o`). */
    runs: () => void
  }
}) {
  const { exit } = useApp()
  const wide = step === 'Findings' && drawer && width >= DRAWER_MIN
  const lead = Math.max(0, Math.floor((width - (DRAWER + 2 + COLUMN)) / 2))
  const column = wide ? { left: 0, width: COLUMN } : columnOf(width)
  const inner = column.width - 4
  const [scroll, setScroll] = useState(0)
  const [mode, setModeState] = useState<Mode>()
  const setMode = (next: Mode | undefined) => { setModeState(next); onPrompt(next !== undefined) }
  // A prompt open when the review goes (a resize below the minimum) is not open any more.
  useEffect(() => () => onPrompt(false), [])
  const steps: StepState[] = stepsOf(target, step, visited)
  const review = target.latest?.review
  const readEntries = review ? guideEntries(review) : []
  const checks = review?.manualChecks ?? []
  const cases = review ? handoff(review).cases : []
  const queuedKeys = new Set(queue.map((entry) => entry.key))

  // The item on screen in the step that shows one at a time.
  const one = step === 'Findings' || step === 'Read' || step === 'Test' ? step : undefined
  const count = step === 'Findings' ? findings.length : step === 'Read' ? readEntries.length : step === 'Test' ? checks.length : 0
  const at = one ? Math.min(positions[one], Math.max(0, count - 1)) : 0
  const finding = step === 'Findings' ? findings[at] : undefined
  const entry = step === 'Read' ? readEntries[at] : undefined
  const check = step === 'Test' ? checks[at] : undefined
  const mine = finding ? queue.filter((one) => one.key === keyOf(finding)) : []

  const lines: Line[] = step === 'Findings'
    ? (finding ? findingCardLines(finding, inner, mine) : [{ key: 'none', node: <Text color={MUTED}>No findings to go through.</Text> }])
    : step === 'Read'
      ? (entry ? readCardLines(entry, inner, readDone.has(readKey(entry))) : [{ key: 'none', node: <Text color={MUTED}>This review has no reading guide.</Text> }])
      : step === 'Test'
        ? (check && review ? checkCardLines(check, review, inner)
          : review && cases.length ? casesCardLines(review, inner, (item) => cases.find((c) => c.item.id === item.id)?.word ?? '')
            : [{ key: 'none', node: <Text color={MUTED}>Nothing to test by hand in this review.</Text> }])
        : step === 'Understand' && review
          ? understandLines(review, findings, inner)
          : status && !review
            ? [{ key: 'running', node: <Text bold>{status}</Text> }, { key: 'gap', node: <Text> </Text> }, { key: 'hint', node: <Text color={MUTED}>The report opens here when the run finishes.</Text> }]
            : step === 'Send' ? [] : [{ key: 'later', node: <Text color={MUTED}>Nothing here yet. tab goes to the next step.</Text> }]

  // Rows: the stepper, a blank, the counter, the card, the buttons and what is next; the card takes what is left.
  const withCounter = count > 0 && one !== undefined
  const withButtons = (one !== undefined && (count > 0 || mode !== undefined)) || (step === 'Understand' && Boolean(review))
  const available = Math.max(3, height - 2 - (withCounter ? 3 : 1) - (withButtons ? 1 : 0))
  // As tall as the item needs, but never under 12 rows, so the card does not jump from one item to the next.
  const needed = step === 'Send' ? sendRows + 2 : lines.length + 2
  const cardRows = Math.min(available, Math.max(needed, step === 'Send' ? 8 : 12))
  const room = cardRows - 2
  const last = Math.max(0, lines.length - room)
  const top = Math.min(scroll, last)
  const more = lines.length > room
  const shown = lines.slice(top, top + (more && top < last ? room - 1 : room))

  const move = (to: number) => { if (!one) return; setScroll(0); setMode(undefined); onPosition(one as keyof Positions, Math.max(0, Math.min(count - 1, to))) }
  const go = (name: StepName | undefined) => { if (name) { setScroll(0); setMode(undefined); onStep(name) } }
  const decidable = finding && finding.decideOn
  const undoable = finding && (mine.length > 0 || Boolean(finding.decision))
  const hasStep = (name: StepName) => steps.some((one) => one.name === name)

  useInput((input, key) => {
    if (busy) return input === 'q' ? exit() : undefined
    if (mode) {
      if (key.escape) return setMode(undefined)
      if (mode.name === 'end') {
        setMode(undefined)
        if (input === 'w') return go('Send')
        if (input === 't' && hasStep('Test')) return go('Test')
        return
      }
      // The prompt acts on what it was opened on; if a refresh took that away, drop the prompt.
      const onFinding = findings.find((one) => keyOf(one) === mode.on)
      const onCheck = checks.find((one) => one.id === mode.on)
      if (mode.name === 'result') {
        if (!onCheck) { setMode(undefined); return onNote('That check changed under you, so nothing was recorded.') }
        if (key.return) {
          const note = mode.line.text.trim()
          if (mode.status === 'fail' && !note) return onNote('Say what you saw: a fail needs it.')
          setMode(undefined)
          return actions.check(onCheck, mode.status, note || undefined)
        }
        const next = editLine(mode.line, input, key)
        return next ? setMode({ ...mode, line: next }) : undefined
      }
      if (!onFinding) { setMode(undefined); return onNote('That finding changed under you, so nothing was recorded.') }
      if (mode.name === 'kind') {
        const kind = DISMISS_KINDS.find((one) => one.key === input)
        return kind ? setMode({ name: 'reason', on: mode.on, kind, line: typedOf() }) : undefined
      }
      if (mode.name === 'reason') {
        if (key.return) {
          const reason = mode.line.text.trim()
          if (mode.kind.required && !reason) return onNote(`Say it first: ${mode.kind.ask.toLowerCase()}.`)
          setMode(undefined)
          return actions.dismiss(onFinding, mode.kind.kind, reason || undefined)
        }
        const next = editLine(mode.line, input, key)
        return next ? setMode({ ...mode, line: next }) : undefined
      }
      setMode(undefined)
      return input === 'y' ? actions.reopen(onFinding) : onNote('Kept the decision.')
    }
    if (key.escape) return onBack()
    if (input === 'q') return exit()
    if (input === '?') return onHelp()
    if (input === 'w') return go('Send')
    if (input === 'a') return actions.agent()
    if (input === 'A') return actions.openAgent()
    if (input === 'o') return actions.runs()
    if (input === '/') return findings.length ? onPicker() : onNote('This review has no findings.')
    if (key.tab) return go(stepBy(steps, step, key.shift ? -1 : 1))
    if (/^[1-9]$/.test(input) && steps[Number(input) - 1]) return go(steps[Number(input) - 1].name)
    if (step === 'Send') return
    if (input === 'j' || key.downArrow) return setScroll(Math.min(top + 1, last))
    if (input === 'k' || key.upArrow) return setScroll(Math.max(0, top - 1))
    if (step === 'Understand' && key.return) return go(stepBy(steps, step, 1))
    if (!one) return
    if (step === 'Test' && input === 'h') return actions.handoff()
    if (key.return && at >= count - 1) {
      if (step === 'Findings' && count) return setMode({ name: 'end' })
      return onNote(step === 'Read' ? 'That was the last file. tab goes to the next step.' : 'That was the last check. tab goes to the next step.')
    }
    if (input === 'l' || key.rightArrow || key.return) return move(at + 1)
    if (input === 'h' || key.leftArrow) return move(at - 1)
    if (step === 'Read') {
      if (input === ' ' && entry) { actions.read(readKey(entry)); return }
      if (input === 'e') return actions.editor(entry ? { path: entry.path, line: lineOf(entry.line) } : undefined)
      return
    }
    if (step === 'Test') {
      const result = RESULTS[input as keyof typeof RESULTS]
      if (!result) return
      if (!check) return onNote('There is no check here to record.')
      if (!target.latest?.review) return onNote('No finished run with a report to record on.')
      return setMode({ name: 'result', on: check.id, status: result.status, line: typedOf() })
    }
    if (input === 'b') return actions.drawer()
    if (!finding) return
    if (input === 'c') return actions.copy(finding)
    if (input === 'e') return actions.editor(finding.detail ? locationOf(finding.detail) : undefined)
    if (input === 'p' || input === 'f') {
      const kind = input === 'p' ? 'post' : 'issue'
      // A queued one can always be taken out; a new one only for a finding still in play.
      if (findingFate(finding) !== 'open' && !mine.some((entry) => entry.kind === kind)) return onNote('It is dismissed or settled: press u to undo that first.')
      return actions.queue(finding, kind)
    }
    if (input === 'd') return decidable ? setMode({ name: 'kind', on: keyOf(finding) }) : onNote('No finished run still has this finding to record a decision on.')
    if (input === 'u') {
      if (mine.length) return actions.unqueue(finding)
      return finding.decision ? setMode({ name: 'undo', on: keyOf(finding) }) : onNote('Nothing to undo on this finding.')
    }
  }, { isActive: active })

  const next = step === 'Findings' ? findings[at + 1] : undefined
  const row = (() => {
    const room = column.width - 22
    if (count * 2 > room) return ''
    if (step === 'Findings') return dots(findings, at, room, queuedKeys)
    if (step === 'Read') return readEntries.map((one, i) => (i === at ? '●' : readDone.has(readKey(one)) ? '✓' : '○')).join(' ')
    if (step === 'Test') return checks.map((one, i) => (i === at ? '●' : one.result?.status === 'pass' ? '✓' : one.result?.status === 'fail' ? '✗' : one.result?.status === 'skip' ? '-' : '○')).join(' ')
    return ''
  })()
  const noun = step === 'Read' ? 'File' : step === 'Test' ? 'Check' : 'Finding'
  const buttons: ReactNode = (() => {
    if (mode?.name === 'kind') {
      return <Text wrap="truncate-end"><Text bold>Why dismiss it?</Text>{DISMISS_KINDS.map((one) => <Text key={one.key}>{'  '}<Text color={C.accent}>{one.key}</Text><Text color={MUTED}>{` ${one.short}`}</Text></Text>)}<Text color={MUTED}>{'  esc'}</Text></Text>
    }
    if (mode?.name === 'reason') {
      return <Text wrap="truncate-start"><Text bold>{mode.kind.ask}</Text><Text color={C.accent}>{'  › '}</Text><Caret line={mode.line} width={column.width - mode.kind.ask.length - 6} /></Text>
    }
    if (mode?.name === 'result') {
      return <Text wrap="truncate-start"><Text bold>{RESULTS[mode.status === 'pass' ? 'y' : mode.status === 'fail' ? 'x' : 's'].ask}</Text><Text color={C.accent}>{'  › '}</Text><Caret line={mode.line} width={column.width - RESULTS[mode.status === 'pass' ? 'y' : mode.status === 'fail' ? 'x' : 's'].ask.length - 6} /></Text>
    }
    if (mode?.name === 'undo') return <Text><Text bold>Undo your decision on this finding?</Text><Text color={MUTED}>{'  y yes · any other key keeps it'}</Text></Text>
    if (mode?.name === 'end') {
      return <Text wrap="truncate-end"><Text bold>That was the last finding.</Text><Text color={C.accent}>{'  w'}</Text><Text color={MUTED}>{' wrap up'}</Text>{hasStep('Test') ? <Text><Text color={C.accent}>{'  t'}</Text><Text color={MUTED}>{' test'}</Text></Text> : null}<Text color={MUTED}>{'  esc stay'}</Text></Text>
    }
    if (step === 'Understand') {
      return (
        <Box width={column.width} justifyContent="space-between">
          {findings.length ? <Button keyName="/" label={`Browse ${findings.length} finding${findings.length === 1 ? '' : 's'}`} /> : <Text> </Text>}
          <Button keyName="⏎" label={`${stepBy(steps, step, 1)} →`} primary />
        </Box>
      )
    }
    // Narrow: the keys alone, so a button never breaks over two rows.
    const narrow = column.width < 60
    const nextButton = <Button keyName="→" label={narrow ? '' : 'next'} primary />
    if (step === 'Read') {
      return (
        <Box width={column.width} justifyContent="space-between" height={1} overflow="hidden">
          <Box flexShrink={0}><Button keyName="space" label={narrow ? '' : entry && readDone.has(readKey(entry)) ? 'mark unread' : 'mark read'} /><Text> </Text><Button keyName="e" label={narrow ? '' : 'open'} /></Box>
          {nextButton}
        </Box>
      )
    }
    if (step === 'Test') {
      return (
        <Box width={column.width} justifyContent="space-between" height={1} overflow="hidden">
          <Box flexShrink={0}><Button keyName="y" label={narrow ? '' : 'pass'} /><Text> </Text><Button keyName="x" label={narrow ? '' : 'fail'} /><Text> </Text><Button keyName="s" label={narrow ? '' : 'skip'} /></Box>
          {nextButton}
        </Box>
      )
    }
    const has = (kind: 'post' | 'issue') => mine.some((entry) => entry.kind === kind)
    return (
      <Box width={column.width} justifyContent="space-between" height={1} overflow="hidden">
        <Box flexShrink={0}>
          <Button keyName="d" label={narrow ? '' : 'dismiss'} />
          <Text> </Text><Button keyName="f" label={narrow ? (has('issue') ? '◆' : '') : has('issue') ? 'issue queued' : 'file issue'} />
          <Text> </Text><Button keyName="p" label={narrow ? (has('post') ? '◆' : '') : has('post') ? 'comment queued' : 'post'} />
          {undoable ? <><Text> </Text><Button keyName="u" label={narrow ? '' : 'undo'} /></> : null}
        </Box>
        {nextButton}
      </Box>
    )
  })()

  const right = (
    <Box flexDirection="column" width={column.width} flexShrink={0}>
      {withCounter ? (
        <Box width={column.width} justifyContent="space-between">
          <Text bold>{`${noun} ${at + 1} of ${count}`}</Text>
          <Text color={C.accent}>{row}</Text>
        </Box>
      ) : null}
      <Box borderStyle="round" borderColor={C.borderFocus} width={column.width} height={cardRows} paddingX={1} flexDirection="column" overflow="hidden">
        {step === 'Send' ? send : shown.map((line) => <Box key={line.key} flexShrink={0}>{line.node}</Box>)}
        {more && top < last ? <Text color={MUTED}>↓ more · ↑/↓ scroll</Text> : null}
      </Box>
      {withButtons ? <Box width={column.width}>{buttons}</Box> : null}
      {withCounter && next ? <Text color={MUTED} wrap="truncate-end">{`Up next  ${next.detail?.title ?? next.rule}`}</Text> : null}
    </Box>
  )
  const listRows = cardRows + 1 - 2
  const first = Math.max(0, Math.min(at - Math.floor(listRows / 2), Math.max(0, findings.length - listRows)))
  return (
    <Box flexDirection="column" width={width}>
      <Stepper steps={steps} width={width} />
      <Text> </Text>
      {wide ? (
        <Box width={width}>
          <Box position="absolute" marginLeft={lead} borderStyle="round" borderColor={C.border} width={DRAWER} height={cardRows + 1} flexDirection="column" overflow="hidden">
            {findings.slice(first, first + listRows).map((one, i) => <ListRow key={keyOf(one)} finding={one} current={first + i === at} width={DRAWER - 2} queued={queuedKeys.has(keyOf(one))} />)}
          </Box>
          <Box paddingLeft={lead + DRAWER + 2} width={width}>{right}</Box>
        </Box>
      ) : (
        <Box paddingLeft={column.left} width={width}>{right}</Box>
      )}
    </Box>
  )
}
