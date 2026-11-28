/**
 * Usage (#154, #167): counts over every review in this repository, in seven tabs.
 * Tokens: the input tokens finished runs used, over every level by stage, then
 * per level by stage, each with its share and a bar. Runs: every run by how it
 * stands now (finished, going, interrupted, abandoned and why), then per level.
 * Findings: what became of them (filed, dismissed by kind, resolved, open,
 * unknown). Yield: accepted findings per 1k input tokens by level and stage,
 * with their tokens and time (stage-yield.ts). Rules: per rule and per source
 * model, findings filed, dismissed (the rate, and by kind) and resolved
 * (findingStats). Stages: each stage's final state, what was left failed and
 * why, and its skips by kind and reason (stageOutcomes). Lite: routed and
 * overridden shares, Lite reviews a deeper one followed, and what Lite missed
 * (lite-misses.ts). The first three are `repoOverview`, read when the screen
 * opens; the other four `repoAnalytics` (overview.ts), from the stats export,
 * read once when one of them first shows, since that takes longer. Both are the
 * numbers `reviewkit status --verbose` and `--json` print. Where a tab's rows
 * say more than fits, a line under them spells out the selected one. `c` copies
 * the selected row, `C` the tab. It changes nothing.
 */
import { useEffect, useState } from 'react'
import { Box, Text, useApp, useInput } from 'ink'
import { LEVELS } from '../../review/depth'
import { CATEGORIES } from '../../review/findings'
import { inLevelOrder } from '../../review/profiles'
import type { RepoAnalytics, RepoOverview, RunCounts, TokenCount } from '../../review/overview'
import { UNATTRIBUTED, type YieldRow } from '../../review/stage-yield'
import { formatTokens } from '../../review/usage-format'
import { duration } from '../progress'
import { copiedMessage } from '../clipboard'
import { safeText, truncate } from '../model'
import type { ReviewSource } from '../source'
import { ACCENT, C, GLYPH, MUTED, TONE } from '../theme'
import { HELP, KeyHelp } from '../components/Help'
import { Pane, PANE_X, PANE_Y } from '../components/Pane'
import { Shell, shellBody, useShell, type Toast } from '../components/Shell'
import { Viewport, type Row } from '../components/Viewport'

export const USAGE_TABS = ['Tokens', 'Runs', 'Findings', 'Yield', 'Rules', 'Stages', 'Lite'] as const
type TabName = (typeof USAGE_TABS)[number]

/** Where to look for more: the dim line at the foot of every tab. */
export const USAGE_MORE = 'More: reviewkit status --verbose · every number: status --json or --csv'
const USAGE_MORE_SHORT = 'More: reviewkit status --verbose'

/** A selectable row: a name, its count, its share of what it is part of, and the line `c` copies. */
interface Line {
  kind: 'row'
  label: string
  /** How far it is indented under the rows it is part of: 0 for a total. */
  depth: number
  value: string
  /** 0..1 of the whole the bar is drawn against; undefined draws no bar. */
  share?: number
  /** After the bar where there is room: runs, calls. */
  extra?: string
  /** Draw the share even on a total (depth 0) and at 100%: a rate, not a part of a whole. */
  rate?: boolean
  color?: string
  /** On a tab with `details`, the selected row spelled out, after its label; `C` copies it too. */
  detail?: string
  copy: string
}
type Entry = Line | { kind: 'heading'; text: string } | { kind: 'gap' }

interface TabView {
  /** Muted lines over the rows: what the tab counts. */
  notes: { text: string; color?: string }[]
  entries: Entry[]
  /** A line under the rows spells out the selected one (its `detail`, else its `copy`). */
  details?: boolean
  /** The widest the text after the bar gets; 30 unless the tab says. */
  extraMax?: number
}

const count = (n: number) => n.toLocaleString('en-US')
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? '' : 's'}`
const percent = (share: number | undefined) => (share === undefined ? '' : `${Math.round(share * 100)}%`)
const share = (part: number, whole: number) => (whole > 0 ? part / whole : 0)
/** Whether a row draws its share as a percentage: a part of something, or a rate. */
const showsShare = (line: Line) => line.share !== undefined && (line.depth > 0 || line.share < 1 || !!line.rate)
/** Summed time, or that it wasn't recorded: never 0s for a time no run recorded. */
const took = (ms: number | null | undefined) => (ms === null || ms === undefined ? 'not recorded' : ms < 1000 ? '<1s' : duration(ms))
const per1k = (rate: number | null) => (rate === null ? '-' : rate.toFixed(3))

function tokensTab(overview: RepoOverview): TabView {
  const { tokens } = overview
  const { measured, unmeasured } = tokens.runs
  const notes: TabView['notes'] = [
    { text: `Input tokens, cache included, of ${plural(measured, 'finished run')}` },
    ...(unmeasured ? [{ text: `${plural(unmeasured, 'run')} without a usage record, left out`, color: TONE.warn }] : []),
  ]
  if (!measured) {
    return { notes, entries: [{ kind: 'row', label: 'No usage recorded yet', depth: 0, value: '', copy: 'Tokens: no finished run has a usage record yet' }] }
  }
  const tokenLine = (label: string, of: string, used: TokenCount, whole: number, depth: number): Line => ({
    kind: 'row', label, depth, value: formatTokens(used.inputTokens), share: share(used.inputTokens, whole),
    extra: plural(used.calls, 'call'),
    copy: `${of}: ${count(used.inputTokens)} input tokens (${formatTokens(used.inputTokens)}, ${percent(share(used.inputTokens, whole))}), ${plural(used.calls, 'call')}`
      + `, output ${count(used.tokens.output)}`,
  })
  const entries: Entry[] = [
    tokenLine('Every level', `Tokens, every level (${plural(measured, 'run')})`, tokens.total, tokens.total.inputTokens, 0),
    ...tokens.stages.map((stage) => tokenLine(stage.stage, `Tokens, every level, ${stage.stage}`, stage, tokens.total.inputTokens, 1)),
  ]
  for (const row of inLevelOrder(tokens.levels)) {
    const runs = row.runs.measured
      ? `${plural(row.runs.measured, 'run')}${row.runs.unmeasured ? `, ${count(row.runs.unmeasured)} unmeasured` : ''}`
      : `${plural(row.runs.unmeasured, 'run')}, unmeasured`
    entries.push({ kind: 'gap' })
    if (!row.runs.measured) {
      entries.push({ kind: 'row', label: row.levelLabel, depth: 0, value: '-', extra: runs, copy: `Tokens, ${row.level}: not measured (${runs})` })
      continue
    }
    entries.push({ ...tokenLine(row.levelLabel, `Tokens, ${row.level} (${runs})`, row.total, tokens.total.inputTokens, 0), extra: runs })
    for (const stage of row.stages) entries.push(tokenLine(stage.stage, `Tokens, ${row.level}, ${stage.stage}`, stage, row.total.inputTokens, 1))
  }
  return { notes, entries }
}

/** A RunCounts as rows: the total, then each outcome, and why runs stopped where any did. */
function runLines(runs: RunCounts, of: string): Line[] {
  const line = (label: string, n: number, sub = false, color?: string): Line => ({
    kind: 'row', label, depth: sub ? 2 : 1, value: count(n), share: share(n, runs.total), color,
    copy: `${of}, ${label.toLowerCase()}: ${count(n)} of ${count(runs.total)}`,
  })
  const { interrupted, abandoned } = runs
  return [
    { ...line('Finished', runs.finished), color: TONE.good },
    line('Still going', runs.active, false, runs.active ? C.info : undefined),
    ...(runs.preparing ? [line('Preparing', runs.preparing, false, C.info)] : []),
    line('Interrupted', interrupted.total, false, interrupted.total ? TONE.warn : undefined),
    ...(interrupted.failed ? [line('failed', interrupted.failed, true)] : []),
    ...(interrupted.interrupted ? [line('stopped', interrupted.interrupted, true)] : []),
    ...(interrupted.unknown ? [line('why not recorded', interrupted.unknown, true)] : []),
    line('Abandoned', abandoned.total),
    ...(abandoned.cancelled ? [line('cancelled', abandoned.cancelled, true)] : []),
    ...(abandoned.replaced ? [line('replaced', abandoned.replaced, true)] : []),
    ...(abandoned.setupFailed ? [line('setup failed', abandoned.setupFailed, true)] : []),
    ...(abandoned.stale ? [line('expired', abandoned.stale, true)] : []),
    ...(abandoned.unknown ? [line('why not recorded', abandoned.unknown, true)] : []),
  ]
}

function runsTab(overview: RepoOverview): TabView {
  const { total, levels, notReviews } = overview.runs
  const notes: TabView['notes'] = [{ text: `Every run in this repository, by how it stands now${notReviews ? ` · ${plural(notReviews, 'QA run')} among them` : ''}` }]
  if (!total.total) return { notes, entries: [{ kind: 'row', label: 'No runs yet', depth: 0, value: '', copy: 'Runs: none yet' }] }
  const entries: Entry[] = [
    { kind: 'row', label: 'Every run', depth: 0, value: count(total.total), share: 1, copy: `Runs: ${count(total.total)}${notReviews ? `, ${plural(notReviews, 'QA run')} among them` : ''}` },
    ...runLines(total, 'Runs'),
    { kind: 'gap' },
    { kind: 'heading', text: 'By level' },
  ]
  for (const { level: name, levelLabel, runs } of inLevelOrder(levels)) {
    const stopped = runs.interrupted.total + runs.abandoned.total
    const going = runs.active + runs.preparing
    const parts = [`${count(runs.finished)} finished`, ...(going ? [`${count(going)} going`] : []), ...(stopped ? [`${count(stopped)} stopped`] : [])]
    entries.push({
      kind: 'row', label: levelLabel, depth: 0, value: count(runs.total), share: share(runs.total, total.total), extra: parts.join(' · '),
      copy: `Runs, ${name}: ${count(runs.total)} (${parts.join(', ')}; ${count(runs.interrupted.total)} interrupted, ${count(runs.abandoned.total)} abandoned)`,
    })
  }
  return { notes, entries }
}

function findingsTab(overview: RepoOverview): TabView {
  const f = overview.findings
  const notes: TabView['notes'] = [
    { text: `Each finding once per PR, over ${plural(f.runs.tracked, 'code review')}${f.runs.untracked ? ` · ${plural(f.runs.untracked, 'older one')} without statuses` : ''}` },
  ]
  if (!f.total) return { notes, entries: [{ kind: 'row', label: 'No findings yet', depth: 0, value: '', copy: 'Findings: none yet' }] }
  const line = (label: string, n: number, { depth = 1, color, about }: { depth?: number; color?: string; about?: string } = {}): Line => ({
    kind: 'row', label, depth, value: count(n), share: share(n, f.total), color,
    copy: `Findings, ${label.toLowerCase()}: ${count(n)} of ${count(f.total)}${about ? ` (${about})` : ''}`,
  })
  const kinds = f.dismissedByKind
  const entries: Entry[] = [
    { kind: 'row', label: 'Every finding', depth: 0, value: count(f.total), share: 1, copy: `Findings: ${count(f.total)}, ${count(f.tracked)} followed by statuses` },
    line('Filed', f.filed, { color: TONE.good }),
    line('Dismissed', f.dismissed),
    ...(kinds.contradicted ? [line('contradicted', kinds.contradicted, { depth: 2 })] : []),
    ...(kinds.decided ? [line('decided', kinds.decided, { depth: 2 })] : []),
    ...(kinds['not-worth-it'] ? [line('not worth it', kinds['not-worth-it'], { depth: 2 })] : []),
    ...(kinds.unknown ? [line('kind not recorded', kinds.unknown, { depth: 2 })] : []),
    line('Resolved', f.resolved, { color: TONE.good, about: 'a later run no longer raised it; overlaps filed and dismissed' }),
    line('Open', f.open, { color: f.open ? TONE.warn : undefined, about: 'no decision, not resolved' }),
    ...(f.unknown ? [line('Unknown', f.unknown, { color: MUTED, about: 'from runs before finding statuses' })] : []),
  ]
  return {
    notes: [...notes, { text: 'Resolved overlaps filed and dismissed: they don’t sum.', color: MUTED }],
    entries,
  }
}

/** A row of the stage yield: accepted findings per 1k input tokens, then what it raised, its tokens and its time. */
function yieldLine(label: string, of: string, row: Omit<YieldRow, 'stage'> & { stage?: string }, depth: number): Line {
  const input = row.inputTokens === null
    ? (row.stage === UNATTRIBUTED ? 'no tokens: no stage recorded' : 'input tokens not recorded')
    : `${formatTokens(row.inputTokens)} input`
  const detail = `${row.acceptedPer1kInputTokens === null ? 'no rate' : `${per1k(row.acceptedPer1kInputTokens)} accepted per 1k input tokens`}`
    + ` · ${plural(row.findings, 'finding')}: ${count(row.accepted)} accepted, ${count(row.dismissed)} dismissed, ${count(row.open)} open`
    + ` · ${input} · time ${took(row.timeMs)} · scripts ${took(row.scriptMs)} · ${plural(row.runs, 'run')}`
  return {
    kind: 'row', label, depth, value: per1k(row.acceptedPer1kInputTokens),
    extra: `${count(row.accepted)} of ${count(row.findings)} accepted · ${input} · time ${took(row.timeMs)}`,
    detail, copy: `${of}: ${detail}`,
  }
}

function yieldTab(analytics: RepoAnalytics): TabView {
  const { runs, levels } = analytics.yield
  const left = [runs.noUsage ? `${plural(runs.noUsage, 'run')} without a usage record` : '', runs.noStatuses ? `${plural(runs.noStatuses, 'run')} without finding statuses` : ''].filter(Boolean)
  const notes: TabView['notes'] = [
    { text: `Accepted findings per 1k input tokens, over ${plural(runs.measured, 'run')} with usage and statuses` },
    ...(left.length ? [{ text: `Left out: ${left.join(', ')}`, color: TONE.warn }] : []),
    { text: 'Accepted: filed or resolved, not dismissed. A finding two stages raised counts in both.', color: MUTED },
  ]
  if (!levels.length) {
    return { notes, entries: [{ kind: 'row', label: 'Nothing measured yet', depth: 0, value: '', copy: 'Yield: no finished run has both a usage record and finding statuses yet' }] }
  }
  const entries: Entry[] = []
  for (const { level, levelLabel, total, stages } of inLevelOrder(levels)) {
    if (entries.length) entries.push({ kind: 'gap' })
    entries.push(yieldLine(levelLabel, `Yield, ${level}, all stages`, total, 0))
    // Rows with only time or skips (`status --json` has them) have nothing this tab shows.
    for (const row of stages.filter((r) => r.inputTokens !== null || r.findings > 0)) entries.push(yieldLine(row.stage, `Yield, ${level}, ${row.stage}`, row, 1))
  }
  return { notes, entries, details: true, extraMax: 48 }
}

const KIND_LABELS = [['contradicted', 'contradicted'], ['decided', 'decided'], ['not-worth-it', 'not worth it'], ['unknown', 'untyped']] as const

function rulesTab(analytics: RepoAnalytics): TabView {
  const { runs, byRule, byModel } = analytics.outcomes
  const notes: TabView['notes'] = [
    { text: `Each finding once per PR, by its latest decision, over ${plural(runs.tracked, 'run')} with statuses` },
    ...(runs.untracked ? [{ text: `${plural(runs.untracked, 'older run')} without statuses: their findings are unknown, out of the rate`, color: TONE.warn }] : []),
    { text: 'Count: every finding, unknown ones too. %: dismissed of those with statuses.', color: MUTED },
  ]
  if (!byRule.length) return { notes, entries: [{ kind: 'row', label: 'No findings yet', depth: 0, value: '', copy: 'Rules: no findings recorded yet' }] }
  type Counts = Omit<(typeof byRule)[number], 'rule'>
  const line = (name: string, of: string, counts: Counts): Line => {
    const kinds = KIND_LABELS.filter(([kind]) => counts.dismissedByKind[kind]).map(([kind, label]) => `${label} ${count(counts.dismissedByKind[kind])}`)
    const rate = counts.findings ? share(counts.dismissed, counts.findings) : undefined
    // Unknown findings first, so a narrow details line still shows why the rate is missing.
    const detail = `${counts.unknown ? `${count(counts.unknown)} unknown, from before statuses · ` : ''}`
      + `${plural(counts.findings, 'finding')} with statuses: ${count(counts.filed)} filed, ${count(counts.dismissed)} dismissed`
      + `${kinds.length ? ` (${kinds.join(', ')})` : ''}, ${count(counts.resolved)} resolved`
      + ` · ${rate === undefined ? 'no dismissal rate' : `dismissal rate ${percent(rate)}`}`
    return {
      kind: 'row', label: name, depth: 1, value: count(counts.findings + counts.unknown), share: rate, rate: true,
      extra: `${count(counts.filed)} filed · ${count(counts.dismissed)} dismissed · ${count(counts.resolved)} resolved${counts.unknown ? ` · ${count(counts.unknown)} unknown` : ''}`,
      detail, copy: `${of}: ${detail}`,
    }
  }
  return {
    notes,
    entries: [
      { kind: 'heading', text: 'By rule' },
      ...byRule.map(({ rule, ...counts }) => line(rule, `Rule ${rule}`, counts)),
      { kind: 'gap' },
      { kind: 'heading', text: 'By source model' },
      ...byModel.map(({ model, ...counts }) => line(model, `Model ${model}`, counts)),
    ],
    details: true,
    extraMax: 48,
  }
}

const reasonOf = (reason: string | null) => reason ?? 'no reason recorded'

function stagesTab(analytics: RepoAnalytics): TabView {
  const { reviews, rows } = analytics.stages
  const notes: TabView['notes'] = [
    { text: `Each stage's final state in ${plural(reviews, 'finished review')}` },
    { text: 'A stage retried counts by its final state. %: left failed of the reviews it ran in.', color: MUTED },
  ]
  if (!rows.length) return { notes, entries: [{ kind: 'row', label: 'No finished review yet', depth: 0, value: '', copy: 'Stages: no finished review yet' }] }
  const entries: Entry[] = []
  for (const row of rows) {
    const states: [number, string][] = [[row.done, 'done'], [row.failed, 'left failed'], [row.skipped, 'skipped'], [row.pending, 'never started']]
    const parts = states.filter(([n]) => n).map(([n, state]) => `${count(n)} ${state}`)
    const failedShare = row.ran ? share(row.failed, row.ran) : undefined
    const summary = `ran in ${plural(row.ran, 'review')} · ${parts.join(' · ')}${failedShare === undefined ? '' : ` (${percent(failedShare)} left failed)`}`
    entries.push({
      kind: 'row', label: row.stage, depth: 0, value: count(row.ran), share: failedShare, rate: true, color: row.failed ? TONE.warn : undefined,
      extra: parts.join(' · '), detail: summary, copy: `Stage ${row.stage}: ${summary}`,
    })
    if (row.failed) {
      const reasons = new Map<string, string[]>()
      for (const { run, reason } of row.failures) reasons.set(reasonOf(reason), [...reasons.get(reasonOf(reason)) ?? [], run])
      const detail = [...reasons].map(([reason, runs]) => `${reason} (${runs.join(', ')})`).join('; ')
      entries.push({
        kind: 'row', label: 'left failed', depth: 1, value: count(row.failed), color: TONE.warn, extra: [...reasons.keys()].join('; '),
        detail, copy: `Stage ${row.stage}, left failed ${count(row.failed)} of ${count(row.ran)}: ${detail}`,
      })
    }
    for (const kind of new Set(row.skips.map((skip) => skip.kind))) {
      const skips = row.skips.filter((skip) => skip.kind === kind)
      const n = skips.reduce((sum, skip) => sum + skip.runs.length, 0)
      const detail = skips.map((skip) => `${reasonOf(skip.reason)} (${skip.runs.join(', ')})`).join('; ')
      entries.push({
        kind: 'row', label: `skipped: ${kind}`, depth: 1, value: count(n), extra: skips.map((skip) => reasonOf(skip.reason)).join('; '),
        detail, copy: `Stage ${row.stage}, skipped (${kind}) ${count(n)}: ${detail}`,
      })
    }
  }
  return { notes, entries, details: true, extraMax: 48 }
}

const misses = (n: number) => `${count(n)} ${n === 1 ? 'miss' : 'misses'}`

function liteTab(analytics: RepoAnalytics): TabView {
  const { runs, routed, overridden, liteRuns, fastApproval, escalations: up } = analytics.lite
  const notes: TabView['notes'] = [
    { text: `How each review's level was chosen, over ${plural(runs.recorded, 'review')} that recorded it` },
    ...(runs.unrecorded ? [{ text: `${plural(runs.unrecorded, 'older review')} from before routing was recorded, left out`, color: TONE.warn }] : []),
    { text: 'A Lite miss: a Blocker or Should fix a deeper review raised on lines Lite covered.', color: MUTED },
  ]
  if (!runs.recorded) return { notes, entries: [{ kind: 'row', label: 'No routing recorded yet', depth: 0, value: '', copy: 'Lite: no review recorded how its level was chosen yet' }] }
  const levels = (how: 'Routed' | 'Overridden', counts: typeof routed): Line[] => [
    { kind: 'row', label: how, depth: 0, value: count(counts.total), share: share(counts.total, runs.recorded), copy: `Lite, ${how.toLowerCase()}: ${count(counts.total)} of ${count(runs.recorded)} reviews` },
    ...LEVELS.map((level): Line => {
      const n = counts[level]
      return {
        // Nothing to share out when no review was chosen this way: no %, as `status --verbose` says "none".
        kind: 'row', label: level, depth: 1, value: count(n), share: counts.total ? share(n, counts.total) : undefined,
        copy: `Lite, ${how.toLowerCase()}, ${level}: ${count(n)} of ${count(counts.total)}${counts.total ? ` (${percent(share(n, counts.total))})` : ''}`,
      }
    }),
  ]
  // Lite runs a deeper review followed: one Lite run can be followed by several.
  const followed = new Set(up.items.map((item) => `${item.repository} ${item.lite}`)).size
  const covered = CATEGORIES.map((category) => `${category} ${count(up.onCovered[category])}`).join(', ')
  const ready = fastApproval ? fastApproval.ready + fastApproval.closerLook : 0
  const entries: Entry[] = [
    ...levels('Routed', routed),
    ...levels('Overridden', overridden),
    { kind: 'gap' },
    { kind: 'row', label: 'Lite reviews', depth: 0, value: count(liteRuns.total), copy: `Lite reviews: ${count(liteRuns.total)}, ${count(liteRuns.suggested)} suggesting a deeper level` },
    { kind: 'row', label: 'suggested deeper', depth: 1, value: count(liteRuns.suggested), share: share(liteRuns.suggested, liteRuns.total), copy: `Lite reviews suggesting a deeper level: ${count(liteRuns.suggested)} of ${count(liteRuns.total)}` },
    {
      kind: 'row', label: 'followed deeper', depth: 1, value: count(followed), share: share(followed, liteRuns.total),
      extra: `${plural(up.total, 'deeper review')} · ${count(up.suggested)} as suggested · ${count(up.sameHead)} same head`,
      copy: `Lite reviews followed by a full, deeper review: ${count(followed)} of ${count(liteRuns.total)}, by ${plural(up.total, 'deeper review')} (${count(up.suggested)} suggested by Lite, ${count(up.sameHead)} on the same head)`,
    },
    {
      kind: 'row', label: 'Lite misses', depth: 1, value: count(up.misses), color: up.misses ? TONE.warn : undefined, extra: up.total ? covered : undefined,
      detail: `${count(up.misses)} · Blockers and Should fixes on lines Lite covered · every finding there: ${covered}`,
      copy: `Lite misses (Blocker or Should fix on lines Lite covered): ${count(up.misses)} · findings on covered lines: ${covered}`,
    },
  ]
  if (fastApproval) {
    entries.push(
      { kind: 'gap' },
      { kind: 'row', label: 'Fast approval', depth: 0, value: count(ready), copy: `Fast approval: ${count(fastApproval.ready)} ready, ${count(fastApproval.closerLook)} closer look` },
      { kind: 'row', label: 'ready', depth: 1, value: count(fastApproval.ready), share: share(fastApproval.ready, ready), copy: `Fast approval, ready: ${count(fastApproval.ready)} of ${count(ready)}` },
      { kind: 'row', label: 'closer look', depth: 1, value: count(fastApproval.closerLook), share: share(fastApproval.closerLook, ready), copy: `Fast approval, closer look: ${count(fastApproval.closerLook)} of ${count(ready)}` },
      {
        kind: 'row', label: 'misses after ready', depth: 1, value: count(fastApproval.readyMisses), color: fastApproval.readyMisses ? TONE.warn : undefined,
        extra: `across ${plural(fastApproval.readyEscalations, 'deeper review')}`,
        copy: `Lite misses after a ready verdict: ${count(fastApproval.readyMisses)} across ${plural(fastApproval.readyEscalations, 'deeper review')}`,
      },
    )
  }
  if (up.items.length) {
    entries.push({ kind: 'gap' }, { kind: 'heading', text: 'Followed by a deeper review' })
    for (const item of up.items) {
      const onCovered = CATEGORIES.map((category) => `${category} ${count(item.onCovered[category])}`).join(', ')
      const about = `${item.level} · ${item.sameHead ? 'same head' : 'later head'} · ${item.suggested ? 'suggested by Lite' : 'not suggested'}`
      entries.push({
        kind: 'row', label: `${item.lite} → ${item.run}`, depth: 0, value: count(item.misses), color: item.misses ? TONE.warn : undefined, extra: about,
        detail: `${misses(item.misses)} · ${about} · on covered lines: ${onCovered}`,
        copy: `Lite ${item.lite} followed by ${item.run}: ${misses(item.misses)} · ${about} · on covered lines: ${onCovered}`,
      })
    }
  }
  return { notes, entries, details: true, extraMax: 48 }
}

/** The tabs drawn from the overview, read when the screen opens. */
const OVERVIEW_VIEWS: Partial<Record<TabName, (overview: RepoOverview) => TabView>> = { Tokens: tokensTab, Runs: runsTab, Findings: findingsTab }
/** The tabs drawn from the stats export, read when one of them first shows. */
const ANALYTICS_VIEWS: Partial<Record<TabName, (analytics: RepoAnalytics) => TabView>> = { Yield: yieldTab, Rules: rulesTab, Stages: stagesTab, Lite: liteTab }
/** What a tab from the stats export shows while it is read. */
export const USAGE_READING = 'Reading every finished review…'

/** A tab as plain text: what `C` copies. */
function tabText(tab: TabName, view: TabView, repository: string): string {
  const lines = [`Usage · ${tab} · ${repository}`, ...view.notes.map((note) => note.text), ...(tab === 'Findings' ? ['A filed or dismissed finding can be resolved later, by a run that no longer raises it.'] : []), '']
  for (const entry of view.entries) {
    if (entry.kind === 'gap') lines.push('')
    else if (entry.kind === 'heading') lines.push(entry.text)
    else if (view.details && entry.detail) lines.push(`${'  '.repeat(entry.depth)}${entry.label}: ${entry.detail}`)
    else lines.push(`${'  '.repeat(entry.depth)}${entry.label}: ${entry.value}${showsShare(entry) ? ` (${percent(entry.share)})` : ''}${entry.extra ? ` · ${entry.extra}` : ''}`.trimEnd())
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`
}

/** Read the overview once: the source's, or why there is none. */
function readOverview(source: ReviewSource): { overview?: RepoOverview; error?: string } {
  if (!source.overview) return { error: 'Usage can’t be read here: this source keeps no usage.' }
  try {
    return { overview: source.overview() }
  } catch (error) {
    return { error: `Usage can’t be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Read the stats export's part once: the source's, or why there is none. */
function readAnalytics(source: ReviewSource): { analytics?: RepoAnalytics; error?: string } {
  if (!source.analytics) return { error: 'This tab can’t be read here: this source keeps no stats.' }
  try {
    return { analytics: source.analytics() }
  } catch (error) {
    return { error: `This tab can’t be read: ${error instanceof Error ? error.message : String(error)}` }
  }
}

export function Usage({ source, width, height, onBack, onPick, onSettings }: {
  source: ReviewSource
  width: number
  height: number
  onBack: () => void
  /** History. */
  onPick: () => void
  /** Settings and doctor; undefined when they can't open. */
  onSettings?: () => void
}) {
  const { exit } = useApp()
  const { active, focusNav, hasNav, copy } = useShell()
  const [{ overview, error: overviewError }] = useState(() => readOverview(source))
  // Read once, the first time a tab needs it, and kept while the screen is open.
  const [analytics, setAnalytics] = useState<{ analytics?: RepoAnalytics; error?: string }>()
  const [tab, setTab] = useState(0)
  const [cursors, setCursors] = useState<Record<number, number>>({})
  const [help, setHelp] = useState(false)
  const [toast, setShownToast] = useState<Toast>()
  const setToast = (next: Toast | undefined) => setShownToast(next && { ...next, text: safeText(next.text) })

  const tabName = USAGE_TABS[tab]
  const fromExport = ANALYTICS_VIEWS[tabName]
  useEffect(() => {
    if (!fromExport || analytics || !overview) return
    // After this frame, so the tab and "Reading…" show before the read holds the screen.
    const timer = setTimeout(() => setAnalytics(readAnalytics(source)), 0)
    return () => clearTimeout(timer)
  }, [fromExport, analytics, overview, source])
  const error = overviewError ?? (fromExport ? analytics?.error : undefined)
  const reading = !!overview && !!fromExport && !analytics
  const view: TabView = !overview || error ? { notes: [], entries: [] }
    : fromExport ? (analytics?.analytics ? fromExport(analytics.analytics) : { notes: [{ text: USAGE_READING }], entries: [] })
    : OVERVIEW_VIEWS[tabName]!(overview)
  const lines = view.entries.filter((entry): entry is Line => entry.kind === 'row')
  const at = Math.min(cursors[tab] ?? 0, Math.max(0, lines.length - 1))
  const move = (to: number) => setCursors((all) => ({ ...all, [tab]: Math.max(0, Math.min(to, lines.length - 1)) }))
  const switchTo = (to: number) => setTab((to + USAGE_TABS.length) % USAGE_TABS.length)

  /** `c`: the selected row. */
  const copyRow = () => {
    const line = lines[at]
    if (!overview || !line) return setToast({ text: `Nothing to copy here: ${error ? 'usage can’t be read' : reading ? 'still reading' : 'no row selected'}.` })
    setToast({ text: copiedMessage(`${line.label.trim().toLowerCase()} (${tabName.toLowerCase()})`, copy(`${line.copy}\n`, `reviewkit-usage-${tabName.toLowerCase()}-row.txt`)), tone: 'good' })
  }
  /** `C`: the whole tab. */
  const copyTab = () => {
    if (!overview || error) return setToast({ text: 'Nothing to copy here: usage can’t be read.' })
    if (reading) return setToast({ text: 'Nothing to copy yet: still reading.' })
    setToast({ text: copiedMessage(`the ${tabName.toLowerCase()} tab`, copy(tabText(tabName, view, overview.repository), `reviewkit-usage-${tabName.toLowerCase()}.txt`)), tone: 'good' })
  }

  useInput((input, key) => {
    if (help) return
    setToast(undefined)
    if (input === 'q') return exit()
    if (input === '?') return setHelp(true)
    if (key.escape) return hasNav ? focusNav() : onBack()
    if (input === 'c') return copyRow()
    if (input === 'C') return copyTab()
    if (input === 'r') return onPick()
    if (input === 's' && onSettings) return onSettings()
    if (input === 'l' || key.rightArrow || input === ']') return switchTo(tab + 1)
    if (input === 'h' || key.leftArrow || input === '[') return switchTo(tab - 1)
    if (/^[1-9]$/.test(input) && Number(input) <= USAGE_TABS.length) return switchTo(Number(input) - 1)
    if (input === 'j' || key.downArrow) return move(at + 1)
    if (input === 'k' || key.upArrow) return move(at - 1)
    if (input === 'g' || key.home) return move(0)
    if (input === 'G' || key.end) return move(lines.length - 1)
  }, { isActive: active })

  const hide = onSettings ? [] : ['s']
  if (help) return <KeyHelp screen="usage" width={width} height={height} hide={hide} onClose={() => setHelp(false)} />

  const body = shellBody(width, height, hasNav)
  const inner = body.width - PANE_X
  const room = body.height - PANE_Y
  // What goes when the rows are few: the foot line first, then the selected row's details, then the notes.
  const foot = room >= 12
  const details = !!view.details && room >= 10
  const notes = room >= 8 ? view.notes : []
  const rowsHeight = Math.max(1, room - (notes.length ? notes.length + 1 : 0) - (foot ? 2 : 0) - (details ? 2 : 0))

  // Columns: a cursor, the name, the count, its share, a bar where there is room, then what else it says.
  const labelWidth = Math.min(22, Math.max(8, ...lines.map((line) => line.label.length + 2 * line.depth))) + 2
  const valueWidth = Math.max(5, ...lines.map((line) => line.value.length)) + 1
  // A tab whose rows have no share draws neither percentages nor bars, and gives their room to the rest.
  const shares = lines.some((line) => line.share !== undefined)
  const pctWidth = shares ? 6 : 0
  const extraWidth = inner >= 72 ? Math.min(view.extraMax ?? 30, Math.max(0, ...lines.map((line) => (line.extra ?? '').length))) + 2 : 0
  const barWidth = shares ? Math.min(30, inner - 2 - labelWidth - valueWidth - pctWidth - extraWidth - 1) : 0
  const rows: Row[] = []
  let focusRow = 0
  for (const [i, entry] of view.entries.entries()) {
    if (entry.kind === 'gap') { rows.push({ key: `gap:${i}`, node: <Text> </Text> }); continue }
    if (entry.kind === 'heading') { rows.push({ key: `h:${i}`, node: <Text bold color={ACCENT}>{GLYPH.finding} {entry.text}</Text> }); continue }
    const here = lines.indexOf(entry) === at
    const filled = here && active
    if (here) focusRow = rows.length
    const label = `${'  '.repeat(entry.depth)}${entry.label}`
    const filledShare = Math.min(1, Math.max(0, entry.share ?? 0))
    const bar = barWidth >= 6 && entry.share !== undefined ? Math.max(filledShare > 0 ? 1 : 0, Math.round(filledShare * barWidth)) : 0
    rows.push({
      key: `r:${i}`,
      bg: filled ? C.selectedBg : undefined,
      fg: filled ? C.selectedFg : undefined,
      node: (
        <Text>
          <Text color={here && !filled ? ACCENT : undefined} bold={here}>{here ? `${GLYPH.cursor} ` : '  '}</Text>
          <Text bold={here || !entry.depth} color={filled ? undefined : entry.color}>{truncate(label, labelWidth - 1).padEnd(labelWidth)}</Text>
          <Text bold={!entry.depth}>{entry.value.padStart(valueWidth)}</Text>
          {pctWidth ? <Text color={filled ? undefined : MUTED}>{percent(showsShare(entry) ? entry.share : undefined).padStart(pctWidth)}</Text> : null}
          {barWidth >= 6 ? <Text color={filled ? undefined : entry.depth ? MUTED : ACCENT}>{` ${'█'.repeat(bar)}${' '.repeat(Math.max(0, barWidth - bar))}`}</Text> : null}
          {extraWidth ? <Text color={filled ? undefined : MUTED}>{`  ${truncate(entry.extra ?? '', extraWidth - 2)}`}</Text> : null}
        </Text>
      ),
    })
  }

  return (
    <Shell
      width={width}
      height={height}
      crumb={`usage${overview ? `  ›  ${overview.repository}` : ''}`}
      mode="BROWSE"
      keys={HELP.usage}
      hide={hide}
      statusRight={lines.length > 1 ? `${at + 1}/${lines.length}` : undefined}
      toast={toast}
      commands={[
        { id: 'copy-row', label: 'Copy this row', key: 'c', ...(overview && lines[at] ? {} : { reason: 'nothing selected' }), run: copyRow },
        { id: 'copy-tab', label: `Copy the ${tabName.toLowerCase()} tab`, key: 'C', ...(overview && !error ? reading ? { reason: 'still reading' } : {} : { reason: 'usage can’t be read' }), run: copyTab },
        ...USAGE_TABS.map((name, i) => ({ id: `tab:${name}`, label: `usage: ${name}`, key: String(i + 1), run: () => switchTo(i) })),
      ]}
    >
      <Pane tabs={USAGE_TABS.map((label) => ({ label }))} active={tab} width={body.width} height={body.height} focused={active}>
        {error ? <Text color={TONE.bad} wrap="wrap">{error}</Text> : (
          <Box flexDirection="column" width={inner} height={room}>
            {notes.map((note, i) => <Text key={`n:${i}`} color={note.color ?? MUTED} wrap="truncate-end">{note.text}</Text>)}
            {notes.length ? <Text> </Text> : null}
            <Viewport rows={rows} focus={[focusRow, focusRow]} height={rowsHeight} width={inner} />
            {details ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text wrap="truncate-end">{!lines[at] ? ' ' : lines[at].detail ? `${lines[at].label}: ${lines[at].detail}` : lines[at].copy}</Text></Box> : null}
            {foot ? <Box flexDirection="column" flexShrink={0}><Text> </Text><Text color={MUTED} dimColor wrap="truncate-end">{inner >= USAGE_MORE.length ? USAGE_MORE : USAGE_MORE_SHORT}</Text></Box> : null}
          </Box>
        )}
      </Pane>
    </Shell>
  )
}
