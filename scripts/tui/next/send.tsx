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
import type { QueueEntry } from './queue'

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
  return preview.kind === 'post' ? `Post on PR #${preview.pr} in ${preview.repository}` : `File an issue in ${preview.repository}`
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
export function summaryLines(summary: Summary, planned: readonly Planned[]): string[] {
  const done = [
    summary.dismissed ? `${summary.dismissed} dismissed` : '',
    summary.filed ? `${summary.filed} filed elsewhere` : '',
    summary.checksTotal ? `${summary.checksDone}/${summary.checksTotal} checks recorded${summary.checksFailed ? ` (${summary.checksFailed} failed)` : ''}` : '',
  ].filter(Boolean)
  const ready = planned.filter((item) => item.request).length
  return [
    done.length ? `Decided: ${done.join(' · ')}` : 'Nothing decided yet.',
    ready ? `${plural(ready, 'item')} ready. Each one asks first.` : planned.length ? 'Nothing here can be sent any more.' : 'Nothing queued: p or f on a finding queues one.',
  ]
}

/** The Send step's body: the queue as a list you can edit, and the one button that starts sending. */
export function SendStep({ planned, summary, width, rows, active, onStart, onRemove, onReview, reviewQueued }: {
  planned: Planned[]
  summary: Summary
  width: number
  /** How many queue rows fit. */
  rows: number
  active: boolean
  onStart: () => void
  onRemove: (item: Planned) => void
  onReview: () => void
  reviewQueued: boolean
}) {
  const [cursor, setCursor] = useState(0)
  const at = Math.min(cursor, Math.max(0, planned.length - 1))
  useInput((input, key) => {
    if (key.downArrow || input === 'j') return setCursor(Math.min(at + 1, planned.length - 1))
    if (key.upArrow || input === 'k') return setCursor(Math.max(at - 1, 0))
    if (key.return) return planned.some((item) => item.request) ? onStart() : undefined
    if (input === 'x' && planned[at]) return onRemove(planned[at])
    if (input === 'r') return onReview()
  }, { isActive: active })
  const first = Math.max(0, Math.min(at - Math.floor(rows / 2), Math.max(0, planned.length - rows)))
  const narrow = width < 52
  const [lead, next] = summaryLines(summary, planned)
  const ready = planned.filter((item) => item.request).length
  return (
    <Box flexDirection="column" width={width}>
      <Text bold wrap="truncate-end">{lead}</Text>
      <Text color={MUTED} wrap="truncate-end">{next}</Text>
      {planned.length ? <Text> </Text> : null}
      {planned.slice(first, first + rows).map((item, n) => {
        const i = first + n
        return (
          <Text key={`${item.entry.kind}:${item.entry.key}`} wrap="truncate-end" backgroundColor={i === at && !PLAIN ? C.selectedBg : undefined} color={i === at ? C.selectedFg : item.request ? undefined : MUTED}>
            {i === at ? '› ' : '  '}{item.request ? '◆ ' : '✗ '}{item.why ? <Text color={i === at ? C.selectedMuted : TONE.warn}>{`${truncate(item.why, Math.max(6, Math.floor(width / 2)))}  `}</Text> : null}{truncate(item.label, Math.max(8, width - 6))}
          </Text>
        )
      })}
      <Text> </Text>
      <Box justifyContent="space-between" width={width} height={1} overflow="hidden">
        <Box flexShrink={0}>
          {planned.length ? <Button keyName="x" label={narrow ? '' : 'remove'} /> : null}
          <Text> </Text><Button keyName="r" label={narrow ? (reviewQueued ? '◆' : '') : reviewQueued ? 'review queued' : 'post the whole review'} />
        </Box>
        {ready ? <Button keyName="⏎" label={narrow ? `send ${ready} →` : `Review and send ${plural(ready, 'item')} →`} primary /> : <Text> </Text>}
      </Box>
    </Box>
  )
}

/** The exact text about to be sent, scrollable, and the question. */
export function PreviewView({ preview, position, total, width, height, onSend, onSkip, onCancel }: {
  preview: SendPreview
  position: number
  total: number
  width: number
  height: number
  onSend: () => void
  onSkip: () => void
  onCancel: () => void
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
  })
  const column = Math.min(COLUMN, width - 4)
  return (
    <Box flexDirection="column" width={width} paddingLeft={Math.max(0, Math.floor((width - column) / 2))}>
      <Box width={column} justifyContent="space-between">
        <Text bold>{preview.kind === 'post' ? 'Post exactly this?' : 'File exactly this?'}</Text>
        <Text color={MUTED}>{`${position} of ${total}${last ? (at < last ? ' · ↓ more' : '') : ''}`}</Text>
      </Box>
      <Box borderStyle="round" borderColor={C.borderFocus} width={column} paddingX={1} flexDirection="column" height={Math.min(height - 3, head.length + Math.min(body.length, room) + 2)} overflow="hidden">
        {head.map((line, i) => <Text key={`h:${i}`} bold={i === 0} color={i === 0 ? undefined : MUTED}>{line || ' '}</Text>)}
        {body.slice(at, at + room).map((line, i) => <Text key={`b:${at + i}`} color={at + i === 0 || at + i === body.length - 1 ? MUTED : undefined}>{line || ' '}</Text>)}
      </Box>
      <Box width={column} flexWrap="wrap">
        <Button keyName="y" label={preview.kind === 'post' ? 'post it' : 'file it'} primary />
        <Text> </Text><Button keyName="n" label="skip, keep queued" />
        <Text> </Text><Button keyName="esc" label="stop" />
      </Box>
    </Box>
  )
}

