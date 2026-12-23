/**
 * The Send step: everything you chose to post or file while reading, in one
 * place, and the only place anything is sent from. Each queued item is first
 * resolved against the review as it is now (a finding a newer run settled, or
 * one you dismissed since, is not sent), then previewed with the exact text and
 * confirmed one at a time: the preview and the `y` are the same ones the report
 * browser used (source.preview and source.send).
 */
import { useState } from 'react'
import { Box, Text, useInput } from 'ink'
import stringWidth from 'string-width'
import { beginMarker, endMarker } from '../../review/actions'
import { findingFate, mergedTitle, runSeq, safeText, truncate, type MergedLike } from '../model'
import type { OpenedTarget, SendPreview, SendRequest } from '../source'
import { C, MUTED, PLAIN, TONE } from '../theme'
import { Button, COLUMN } from './frame'
import { keyOf } from './model'
import { textOf, type Compose, type QueueEntry, type Verdict } from './queue'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A tab as the spaces to the next stop of 8 columns, so a row's width is what the terminal draws. */
function expandTabs(line: string): string {
  if (!line.includes('\t')) return line
  let out = ''
  let column = 0
  for (const { segment } of graphemes.segment(line)) {
    if (segment === '\t') {
      const pad = 8 - (column % 8)
      out += ' '.repeat(pad)
      column += pad
    } else {
      out += segment
      column += stringWidth(segment)
    }
  }
  return out
}

/**
 * `text` cut into rows at most `width` columns wide, as the terminal draws
 * them (a CJK character or an emoji takes two), every character kept: the
 * preview shows exactly what is sent, and no row is cut off by the pane.
 */
export function hardWrap(text: string, width: number): string[] {
  const size = Math.max(2, width)
  return text.split('\n').flatMap((raw) => {
    const line = expandTabs(raw)
    if (!line) return ['']
    const rows: string[] = []
    let row = ''
    let used = 0
    for (const { segment } of graphemes.segment(line)) {
      const cells = stringWidth(segment)
      if (used + cells > size && row) {
        rows.push(row)
        row = ''
        used = 0
      }
      row += segment
      used += cells
    }
    rows.push(row)
    return rows
  })
}

/** The preview's title: where the text goes. */
export function previewTitle(preview: SendPreview): string {
  if (preview.kind === 'issue') return `File an issue in ${preview.repository}`
  if (preview.event === 'approve') return `Approve PR #${preview.pr} in ${preview.repository}${preview.body ? ', with this text' : ''}`
  if (preview.event === 'request-changes') return `Ask for changes on PR #${preview.pr} in ${preview.repository}`
  return `Post on PR #${preview.pr} in ${preview.repository}`
}

const DRAFT = /issues\/([A-Za-z0-9_][\w.-]*\.md)/

/** One queued item against the review as it is now: what would be sent, or why it won't be. */
export interface Planned {
  entry: QueueEntry
  /** One line for the list: "PR comment · Tenant check is skipped". */
  label: string
  /** What to send, when it can still be sent. */
  request?: SendRequest
  /** Why it can't be, in words. */
  why?: string
}

const KIND_TEXT = { post: 'PR comment', issue: 'issue', whole: 'the whole review' } as const

/** The queue for a target, resolved against what its findings are now. */
export function planOf(target: OpenedTarget, entries: readonly QueueEntry[]): Planned[] {
  return entries.map((entry): Planned => {
    // The list names a finding by what the review says now; the file's own title only when nothing raises it.
    const live: MergedLike | undefined = entry.kind === 'whole' ? undefined : target.findings.find((one) => keyOf(one) === entry.key)
    const title = live ? mergedTitle(live) : safeText(entry.title).slice(0, 80)
    const label = entry.kind === 'whole' ? `${KIND_TEXT.whole} · ${target.subject} · run ${runSeq(target.latest?.run.id ?? entry.run)}` : `${KIND_TEXT[entry.kind]} · ${title}`
    if (entry.kind === 'whole') {
      if (target.pr <= 0) return { entry, label, why: `${target.subject} isn't a PR: there is nothing to post on` }
      return target.latest ? { entry, label, request: { kind: 'post', run: target.latest.run.id, findingIds: [] } } : { entry, label, why: 'no finished run to post' }
    }
    const finding = live
    if (!finding) return { entry, label, why: 'no run raises it any more' }
    const fate = findingFate(finding)
    if (fate !== 'open') return { entry, label, why: fate === 'resolved' ? 'a newer run resolved it' : 'you dismissed it since' }
    if (finding.decision?.status === 'filed') return { entry, label, why: 'already filed or posted' }
    if (entry.kind === 'post') {
      if (target.pr <= 0) return { entry, label, why: `${target.subject} isn't a PR: there is nothing to post on` }
      return finding.decideOn
        ? { entry, label, request: { kind: 'post', run: finding.decideOn.run, findingIds: [finding.decideOn.findingId] } }
        : { entry, label, why: 'no finished run still has it to post it from' }
    }
    // An issue's draft is read from the review as it is now, not from what the file says.
    const draft = finding.detail?.draft ? DRAFT.exec(finding.detail.draft)?.[1] : undefined
    return draft ? { entry, label, request: { kind: 'issue', run: finding.lastRaised.id, draft } } : { entry, label, why: 'it has no issue draft now' }
  })
}

export interface Summary { dismissed: number; filed: number; checksDone: number; checksTotal: number; checksFailed: number }

/** What has been decided on a target so far, for the lead of the Send step. */
export function summaryOf(target: OpenedTarget, findings: readonly MergedLike[]): Summary {
  const checks = target.latest?.review?.manualChecks ?? []
  return {
    dismissed: findings.filter((one) => findingFate(one) === 'dismissed').length,
    filed: findings.filter((one) => one.decision?.status === 'filed').length,
    checksDone: checks.filter((check) => check.result && check.result.status !== 'pending').length,
    checksTotal: checks.length,
    checksFailed: checks.filter((check) => check.result?.status === 'fail').length,
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** The lead lines of the step: what is decided, and what is left. */
export function summaryLines(summary: Summary, units: number, stale: number, finished: boolean): string[] {
  const done = [
    summary.dismissed ? `${summary.dismissed} dismissed` : '',
    summary.filed ? `${summary.filed} filed elsewhere` : '',
    summary.checksTotal ? `${summary.checksDone}/${summary.checksTotal} checks recorded${summary.checksFailed ? ` (${summary.checksFailed} failed)` : ''}` : '',
  ].filter(Boolean)
  return [
    done.length ? `Decided: ${done.join(' · ')}` : 'Nothing decided yet.',
    finished ? 'Finished without posting. d reopens it.'
      : units ? `${plural(units, 'thing')} to send. Each one asks first.`
      : stale ? 'Nothing here can be sent any more.' : 'Nothing to send. space picks findings for a comment; d finishes without posting.',
  ]
}

/** A queued thing that is not a ticked finding: an issue, the whole report, or an item that can't be sent now. */
export type SendRow =
  | { kind: 'finding'; finding: MergedLike; on: boolean; item?: Planned }
  | { kind: 'item'; item: Planned }

/** One thing to send: the comment (with the verdict and your text), a comment from an older run, or an issue. */
export interface Unit {
  id: string
  label: string
  request: SendRequest
  /** The queue entries it takes with it when it is sent. */
  entries: QueueEntry[]
  /** The one that carries the verdict and your own text. */
  primary?: boolean
}

/** The units the queue makes now, in the order they are sent: the comment first, then older runs' comments, then issues. */
export function unitsOf(target: OpenedTarget, planned: readonly Planned[], compose: Compose, entries: readonly QueueEntry[]): Unit[] {
  const sendable = planned.filter((item) => item.request)
  const text = textOf(compose, entries)
  const byRun = new Map<string, { ids: string[]; entries: QueueEntry[]; whole: boolean }>()
  for (const item of sendable) {
    const request = item.request!
    if (request.kind !== 'post') continue
    const group = byRun.get(request.run) ?? { ids: [], entries: [], whole: false }
    group.entries.push(item.entry)
    if (item.entry.kind === 'whole') group.whole = true
    else group.ids.push(...request.findingIds)
    byRun.set(request.run, group)
  }
  const latest = target.latest?.run.id
  // The comment is the whole report's run, else the newest run with a pick, else the latest run when only a verdict or text is set.
  const wholeRun = [...byRun].find(([, group]) => group.whole)?.[0]
  const newest = [...byRun.keys()].sort((a, b) => Number(runSeq(b)) - Number(runSeq(a)))[0]
  const needsOwn = compose.event !== 'comment' || text !== undefined
  const primaryRun = wholeRun ?? newest ?? (needsOwn && target.pr > 0 ? latest : undefined)
  const units: Unit[] = []
  const word = { comment: 'PR comment', approve: 'approve', 'request-changes': 'ask for changes' } as const
  if (primaryRun) {
    const group = byRun.get(primaryRun) ?? { ids: [], entries: [], whole: false }
    const picked = group.whole || group.ids.length > 0
    const request: SendRequest = {
      kind: 'post', run: primaryRun, findingIds: group.whole ? [] : group.ids,
      ...(compose.event !== 'comment' ? { event: compose.event } : {}),
      ...(text !== undefined ? { text } : picked ? {} : { text: '' }),
    }
    const what = group.whole ? 'the whole review' : group.ids.length ? plural(group.ids.length, 'finding') : ''
    units.push({ id: `comment:${primaryRun}`, primary: true, request, entries: group.entries,
      label: `${word[compose.event]}${what ? ` · ${what}` : ''}${text !== undefined ? ' · your text' : ''}` })
    byRun.delete(primaryRun)
  }
  for (const [run, group] of byRun) {
    units.push({ id: `comment:${run}`, request: { kind: 'post', run, findingIds: group.whole ? [] : group.ids }, entries: group.entries,
      label: `PR comment · run ${runSeq(run)} · ${group.whole ? 'the whole review' : plural(group.ids.length, 'finding')}` })
  }
  for (const item of sendable) if (item.request!.kind === 'issue') units.push({ id: `issue:${item.entry.key}`, request: item.request!, entries: [item.entry], label: item.label })
  return units
}

/** What the step lists: every finding still open (ticked when it is in the comment), then the other queued things. */
export function rowsOf(open: readonly MergedLike[], planned: readonly Planned[], prIsPr: boolean): SendRow[] {
  const posts = new Map(planned.filter((item) => item.entry.kind === 'post').map((item) => [item.entry.key, item]))
  const shown = new Set<string>()
  const rows: SendRow[] = []
  if (prIsPr) {
    for (const finding of open) {
      const key = keyOf(finding)
      const item = posts.get(key)
      shown.add(key)
      rows.push({ kind: 'finding', finding, on: Boolean(item?.request), ...(item ? { item } : {}) })
    }
  }
  // Everything else queued: a post whose finding is no longer open (it says why), the whole report, issues.
  for (const item of planned) if (!(item.entry.kind === 'post' && shown.has(item.entry.key) && item.request)) rows.push({ kind: 'item', item })
  return rows
}

const VERDICT_TEXT: Record<Verdict, string> = { comment: 'Comment', approve: 'Approve', 'request-changes': 'Request changes' }
const VERDICT_TONE: Record<Verdict, string | undefined> = { comment: TONE.good, approve: TONE.good, 'request-changes': TONE.warn }

const wordsOf = (text: string) => (text.trim() ? text.trim().split(/\s+/).length : 0)

/** The Send step's body: the comment you are composing (which findings, the verdict, your text), the other queued things, and the buttons. */
export function SendStep({ rows, planned, summary, compose, text, units, reviewQueued, finished, pr, width, room, compact, active, onStart, onToggle, onRemove, onEdit, onVerdict, onReview, onFinish }: {
  rows: SendRow[]
  planned: Planned[]
  summary: Summary
  compose: Compose
  /** Your own text for the comment, when you wrote one that still fits what is picked. */
  text?: string | undefined
  units: Unit[]
  pr: number
  width: number
  /** How many list rows fit. */
  room: number
  /** A short terminal: no blank rows between the parts. */
  compact: boolean
  active: boolean
  reviewQueued: boolean
  /** The review was finished without posting. */
  finished: boolean
  onStart: () => void
  /** Space on a finding: in or out of the comment. */
  onToggle: (finding: MergedLike) => void
  onRemove: (item: Planned) => void
  onEdit: () => void
  onVerdict: () => void
  onReview: () => void
  onFinish: () => void
}) {
  const [cursor, setCursor] = useState(0)
  const at = Math.min(cursor, Math.max(0, rows.length - 1))
  const row = rows[at]
  useInput((input, key) => {
    if (key.downArrow || input === 'j') return setCursor(Math.min(at + 1, rows.length - 1))
    if (key.upArrow || input === 'k') return setCursor(Math.max(at - 1, 0))
    if (key.return) return units.length ? onStart() : undefined
    if (input === ' ' && row?.kind === 'finding') return onToggle(row.finding)
    if (input === 'x' && row) return row.kind === 'finding' ? (row.item ? onRemove(row.item) : undefined) : onRemove(row.item)
    if (input === 'e') return onEdit()
    if (input === 'v') return onVerdict()
    if (input === 'r') return onReview()
    if (input === 'd') return onFinish()
  }, { isActive: active })
  const shownRows = Math.max(1, room)
  const first = Math.max(0, Math.min(at - Math.floor(shownRows / 2), Math.max(0, rows.length - shownRows)))
  const narrow = width < 60
  const [lead, next] = summaryLines(summary, units.length, planned.filter((item) => !item.request).length, finished)
  const picked = rows.filter((one) => one.kind === 'finding' && one.on).length
  const mark = (on: boolean) => (on ? '[x]' : '[ ]')
  return (
    <Box flexDirection="column" width={width}>
      {compact ? null : <Text bold wrap="truncate-end">{lead}</Text>}
      <Text color={MUTED} wrap="truncate-end">{next}</Text>
      {compact ? null : <Text> </Text>}
      <Text bold wrap="truncate-end">{pr > 0 ? `Comment on the PR · ${picked ? plural(picked, 'finding') : 'no findings picked'}` : 'Queued'}</Text>
      {rows.length === 0 ? <Text color={MUTED}>{pr > 0 ? 'No findings are open.' : 'Nothing queued.'}</Text> : null}
      {rows.slice(first, first + shownRows).map((one, n) => {
        const i = first + n
        const on = i === at
        const fg = on ? C.selectedFg : undefined
        if (one.kind === 'finding') {
          const label = `${mergedTitle(one.finding)}`
          return (
            <Text key={`f:${keyOf(one.finding)}`} wrap="truncate-end" backgroundColor={on && !PLAIN ? C.selectedBg : undefined} color={fg}>
              {on ? '› ' : '  '}{mark(one.on)} {truncate(label, Math.max(8, width - 8))}
            </Text>
          )
        }
        const item = one.item
        return (
          <Text key={`${item.entry.kind}:${item.entry.key}`} wrap="truncate-end" backgroundColor={on && !PLAIN ? C.selectedBg : undefined} color={on ? C.selectedFg : item.request ? undefined : MUTED}>
            {on ? '› ' : '  '}{item.request ? '◆ ' : '✗ '}{item.why ? <Text color={on ? C.selectedMuted : TONE.warn}>{`${truncate(item.why, Math.max(6, Math.floor(width / 2)))}  `}</Text> : null}{truncate(item.label, Math.max(8, width - 6))}
          </Text>
        )
      })}
      {compact ? null : <Text> </Text>}
      <Text wrap="truncate-end">
        {'Verdict   '}
        {(['comment', 'approve', 'request-changes'] as const).map((one) => (
          <Text key={one} color={one === compose.event ? VERDICT_TONE[one] : MUTED} bold={one === compose.event}>{`${one === compose.event ? '◉' : '○'} ${VERDICT_TEXT[one]}   `}</Text>
        ))}
      </Text>
      <Text wrap="truncate-end" color={MUTED}>{text !== undefined ? `Text      yours, ${plural(wordsOf(text), 'word')} · e changes it` : picked ? 'Text      made from the findings · e edits it in your editor' : 'Text      none yet · e writes some in your editor'}</Text>
      {compact ? null : <Text> </Text>}
      <Box width={width} height={1} overflow="hidden">
        {rows.some((one) => one.kind === 'finding') ? <><Button keyName="space" label={narrow ? '' : 'in / out'} /><Text> </Text></> : null}
        <Button keyName="e" label={narrow ? '' : 'edit text'} /><Text> </Text>
        <Button keyName="v" label={narrow ? '' : 'verdict'} /><Text> </Text>
        <Button keyName="r" label={narrow ? (reviewQueued ? '◆' : '') : reviewQueued ? 'whole report ✓' : 'whole report'} />
      </Box>
      <Box justifyContent="space-between" width={width} height={1} overflow="hidden">
        <Box flexShrink={0}>
          {planned.length ? <><Button keyName="x" label={narrow ? '' : 'remove'} /><Text> </Text></> : null}
          <Button keyName="d" label={narrow ? '' : finished ? 'reopen' : 'finish, no post'} />
        </Box>
        {units.length ? <Button keyName="⏎" label={narrow ? `send ${units.length} →` : `Review and send ${plural(units.length, 'thing')} →`} primary /> : <Text> </Text>}
      </Box>
    </Box>
  )
}

/** The exact text about to be sent, scrollable, and the question. */
export function PreviewView({ preview, position, total, width, height, onSend, onSkip, onCancel, onEdit }: {
  preview: SendPreview
  position: number
  total: number
  width: number
  height: number
  onSend: () => void
  onSkip: () => void
  onCancel: () => void
  /** `e`: change the text in your editor, then look at it again (a comment only). */
  onEdit?: () => void
}) {
  const [top, setTop] = useState(0)
  const inner = Math.max(10, Math.min(COLUMN, width - 4) - 4)
  const head = [
    previewTitle(preview),
    ...(preview.kind === 'issue' ? [`Title: ${preview.title}`, preview.label ? `Label: ${preview.label}` : 'No label: the repository has no found-in-review label, and none is created'] : []),
    ...(preview.files.length ? [`Records ${preview.files.join(', ')} as filed`] : []),
  ].flatMap((line) => hardWrap(line, inner))
  const body = [beginMarker(preview.token), ...hardWrap(preview.body.replace(/\n$/, ''), inner), endMarker(preview.token)]
  const room = Math.max(3, height - 2 - head.length - 2)
  const last = Math.max(0, body.length - room)
  const at = Math.min(top, last)
  useInput((input, key) => {
    if (key.escape) return onCancel()
    if (key.downArrow || input === 'j') return setTop(Math.min(at + 1, last))
    if (key.upArrow || input === 'k') return setTop(Math.max(0, at - 1))
    if (key.pageDown || input === ' ') return setTop(Math.min(at + room, last))
    if (key.pageUp) return setTop(Math.max(0, at - room))
    if (input === 'y') return onSend()
    if (input === 'n') return onSkip()
    if (input === 'e' && preview.kind === 'post') return onEdit?.()
  })
  const column = Math.min(COLUMN, width - 4)
  return (
    <Box flexDirection="column" width={width} paddingLeft={Math.max(0, Math.floor((width - column) / 2))}>
      <Box width={column} justifyContent="space-between">
        <Text bold>{preview.kind === 'issue' ? 'File exactly this?' : preview.event === 'approve' ? 'Approve with exactly this?' : preview.event === 'request-changes' ? 'Ask for changes with exactly this?' : 'Post exactly this?'}</Text>
        <Text color={MUTED}>{`${position} of ${total}${last ? (at < last ? ' · ↓ more' : '') : ''}`}</Text>
      </Box>
      <Box borderStyle="round" borderColor={C.borderFocus} width={column} paddingX={1} flexDirection="column" height={Math.min(height - 3, head.length + Math.min(body.length, room) + 2)} overflow="hidden">
        {head.map((line, i) => <Text key={`h:${i}`} bold={i === 0} color={i === 0 ? undefined : MUTED}>{line || ' '}</Text>)}
        {body.slice(at, at + room).map((line, i) => <Text key={`b:${at + i}`} color={at + i === 0 || at + i === body.length - 1 ? MUTED : undefined}>{line || ' '}</Text>)}
      </Box>
      <Box width={column} flexWrap="wrap">
        <Button keyName="y" label={preview.kind === 'issue' ? 'file it' : preview.event === 'approve' ? 'approve and post it' : preview.event === 'request-changes' ? 'ask for changes' : 'post it'} primary />
        {preview.kind === 'post' && onEdit ? <><Text> </Text><Button keyName="e" label="edit text" /></> : null}
        <Text> </Text><Button keyName="n" label="skip, keep queued" />
        <Text> </Text><Button keyName="esc" label="stop" />
      </Box>
    </Box>
  )
}

