/**
 * What Lite misses (#97): how a run's level was chosen, which lines a Lite
 * run's diff covered, and the deeper run that followed it on the same head.
 *
 *   routing          automatic routing or an override, stored at run start
 *   coverage         the head lines a Lite run's diffs showed, stored at run start
 *   escalation       a full, deeper run linked to the Lite run just before it
 *   liteStats        the export's `lite` block: shares by level, escalations, misses
 *
 * A finding in the deeper run on a line Lite covered counts by category; a
 * Blocker or Should fix there is a Lite miss. Runs started before these
 * fields were recorded are left out of every count.
 */
import { CATEGORIES } from './findings'
import { LEVELS, type ReviewLevel } from './depth'

/** How a run's level was chosen. `override` covers a level flag and a level the target required (uncommitted work without --intent). */
export interface RouteRecord {
  source: 'automatic' | 'override'
  /** What routing would have picked. */
  automatic: ReviewLevel
  /** Routing's reason for `automatic`: the signals it decided on, such as a risk path or change regions (`N separate diff locations` before #120). */
  reason: string
}

/** Head lines a diff showed, per path: inclusive `[start, end]` ranges, sorted and merged. */
export type Coverage = { path: string; lines: [number, number][] }[]

/** A full run at a deeper level that followed a Lite run of the same target. */
export interface Escalation {
  /** The Lite run's id. */
  run: string
  /** The Lite run's head. */
  head: string
  /** The Lite run's coverage, moved to this run's head. Lines that changed since are dropped. */
  covered: Coverage
  /** The subset covered by Lite runs with a ready fast-approval verdict. */
  readyCovered?: Coverage
}

const RANK: Record<string, number> = { lite: 0, standard: 1, deep: 2, ultra: 3 }
/** Whether `level` does more than Lite. Quick runs from before Lite are neither. */
export const deeperThanLite = (level: string) => (RANK[level] ?? 0) > 0

/** Merge `[start, end]` ranges: sorted, with overlapping and touching ones joined. */
function merge(ranges: [number, number][]): [number, number][] {
  const out: [number, number][] = []
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = out.at(-1)
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end)
    else out.push([start, end])
  }
  return out
}

export interface Hunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  /** The hunk's removed and added lines, without their `-` and `+`. */
  removed: string[]
  added: string[]
}

/**
 * A path as git writes it in a diff header: C-quoted when it has special
 * characters (octal escapes are UTF-8 bytes), and followed by a tab on
 * ---/+++ lines when it has a space.
 */
export function diffPath(text: string): string {
  const raw = text.replace(/\t$/, '')
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw
  const bytes: number[] = []
  const body = raw.slice(1, -1)
  const named: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 }
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'))
      continue
    }
    const next = body[++i]
    const octal = /^[0-7]{3}/.exec(body.slice(i))
    if (octal) {
      bytes.push(parseInt(octal[0], 8))
      i += 2
    } else bytes.push(named[next] ?? next.charCodeAt(0))
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Each file of a `--unified=0` diff: its old and new path (null when added or deleted) and its hunks. */
export function filesOf(diff: string): { from: string | null; to: string | null; hunks: Hunk[] }[] {
  const files: { from: string | null; to: string | null; hunks: Hunk[] }[] = []
  let file: (typeof files)[number] | undefined
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { from: null, to: null, hunks: [] }
      files.push(file)
      continue
    }
    if (!file) continue
    const path = /^(---|\+\+\+) (.*)$/.exec(line)
    if (path && !file.hunks.length) {
      const name = diffPath(path[2])
      const value = name === '/dev/null' ? null : name.replace(/^[ab]\//, '')
      if (path[1] === '---') file.from = value
      else file.to = value
      continue
    }
    // Rename-only and mode-only entries have no ---/+++ lines.
    const rename = /^rename (from|to) (.*)$/.exec(line)
    if (rename && !file.hunks.length) {
      if (rename[1] === 'from') file.from ??= diffPath(rename[2])
      else file.to ??= diffPath(rename[2])
      continue
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      file.hunks.push({
        oldStart: Number(hunk[1]), oldCount: hunk[2] === undefined ? 1 : Number(hunk[2]),
        newStart: Number(hunk[3]), newCount: hunk[4] === undefined ? 1 : Number(hunk[4]),
        removed: [], added: [],
      })
      continue
    }
    const last = file.hunks.at(-1)
    if (last && line.startsWith('-')) last.removed.push(line.slice(1))
    else if (last && line.startsWith('+')) last.added.push(line.slice(1))
  }
  return files
}

/**
 * The head lines a `--unified=0` diff shows: each hunk's new lines. A hunk
 * that only removes lines covers the lines on either side of the gap, where a
 * finding about the removal would point.
 */
export function coverageOf(diff: string): Coverage {
  const out: Coverage = []
  for (const { to, hunks } of filesOf(diff)) {
    if (to === null || !hunks.length) continue
    const lines = hunks.map(({ newStart, newCount }): [number, number] =>
      newCount ? [newStart, newStart + newCount - 1] : [Math.max(1, newStart), newStart + 1])
    out.push({ path: to, lines: merge(lines) })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Move coverage from an earlier head to a later one through the `--unified=0`
 * diff between them. A covered line that the diff changed or removed is
 * dropped, since the deeper run reviews different code there; other lines
 * shift by the lines added and removed above them. A file the diff renames
 * keeps its coverage under the new path, and a deleted file loses it.
 */
export function moveCoverage(coverage: Coverage, diff: string): Coverage {
  const changes = new Map(filesOf(diff).filter((f) => f.from !== null).map((f) => [f.from!, f]))
  const out: Coverage = []
  for (const { path, lines } of coverage) {
    const change = changes.get(path)
    if (!change) {
      out.push({ path, lines: lines.map(([a, b]) => [a, b]) })
      continue
    }
    if (change.to === null) continue
    const moved: [number, number][] = []
    for (const [start, end] of lines) {
      for (let line = start; line <= end; line++) {
        let shift = 0
        let changed = false
        for (const { oldStart, oldCount, newCount } of change.hunks) {
          if (oldCount && line >= oldStart && line < oldStart + oldCount) changed = true
          // A hunk above the line: its removed lines end before it, or it only inserts after a line above it.
          else if (oldCount ? oldStart + oldCount - 1 < line : oldStart < line) shift += newCount - oldCount
        }
        if (!changed) moved.push([line + shift, line + shift])
      }
    }
    if (moved.length) out.push({ path: change.to, lines: merge(moved) })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

/** Every line any of the coverages covers. */
export function unionCoverage(coverages: Coverage[]): Coverage {
  const byPath = new Map<string, [number, number][]>()
  for (const coverage of coverages) for (const { path, lines } of coverage) byPath.set(path, [...(byPath.get(path) ?? []), ...lines])
  return [...byPath].map(([path, lines]) => ({ path, lines: merge(lines) })).sort((a, b) => a.path.localeCompare(b.path))
}

/** Whether `[start, end]` in `path` touches a covered line. */
export function covers(coverage: Coverage, path: string | null, start: number | null, end: number | null): boolean {
  if (path === null || start === null) return false
  const last = end ?? start
  return coverage.some((file) => file.path === path && file.lines.some(([a, b]) => start <= b && last >= a))
}

/** The finished run this run would escalate from, if it is one: the target's newest finished run, when that is a Lite run with recorded coverage. */
export interface EscalationCandidate {
  id: string
  head: string
  level: string
  finishedAt: string | null
  coverage?: Coverage
}

/**
 * The Lite runs a new run escalates, newest first, or an empty list. An
 * escalation is a full (not incremental) run deeper than Lite, started after a
 * finished Lite run of the same target that was the target's newest finished
 * run, on that run's head, or, when a level flag asked for it, on a head that
 * only adds commits to it. Routing a grown change deeper on its own is not an
 * escalation. An incremental run reviews only what came after Lite's head, so
 * it never escalates. The list goes on through the Lite runs just before the
 * newest, while each recorded coverage and is on this run's history: an
 * incremental Lite run covered only its own commits, and the earlier ones the rest.
 */
export function liteRunsToEscalate(
  finished: EscalationCandidate[], run: { level: string; incremental: boolean; head: string; override: boolean },
  isAncestor: (ancestor: string, head: string) => boolean,
): EscalationCandidate[] {
  if (run.incremental || !deeperThanLite(run.level)) return []
  const newestFirst = [...finished].sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
  const newest = newestFirst[0]
  if (!newest || newest.level !== 'lite' || !newest.coverage) return []
  if (newest.head !== run.head && !(run.override && isAncestor(newest.head, run.head))) return []
  const chain: EscalationCandidate[] = []
  for (const lite of newestFirst) {
    if (lite.level !== 'lite' || !lite.coverage || !(lite.head === run.head || isAncestor(lite.head, run.head))) break
    chain.push(lite)
  }
  return chain
}

/**
 * The deeper level a Lite report suggested, with the report line as the
 * reason, or null when it suggested none.
 */
export function liteSuggestion(line: string | undefined | null): string | null {
  const text = line?.trim()
  return text && /--(?:standard|deep|ultra)\b/.test(text) ? text : null
}

// ---- the export's lite block ----

type ByCategory = Record<(typeof CATEGORIES)[number], number>
type ByLevel = Record<ReviewLevel, number>

const byLevel = (): ByLevel => Object.fromEntries(LEVELS.map((level) => [level, 0])) as ByLevel
const byCategory = (): ByCategory => Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as ByCategory

/** The categories whose finding on a covered line counts as a Lite miss. */
export const MISS_CATEGORIES = ['Blocker', 'Should fix'] as const

/** What liteStats reads from each exported run. */
export interface LiteRunInput {
  repository: string
  id: string
  level: string
  routing?: RouteRecord | null
  liteSuggestion?: string | null
  fastApproval?: 'ready' | 'closer-look' | null
  escalates?: {
    run: string
    sameHead: boolean
    liteSuggestion: string | null
    onCovered: ByCategory
    misses: number
    readyMisses?: number
  } | null
}

export interface LiteStats {
  /** Finished runs with their routing recorded, and older ones left out. */
  runs: { recorded: number; unrecorded: number }
  /** Runs whose level came from automatic routing, by level. */
  routed: { total: number } & ByLevel
  /** Runs whose level came from a flag or the target, by level, counted apart. */
  overridden: { total: number } & ByLevel
  /** Finished Lite runs with routing recorded, and how many of their headers suggested a deeper level. */
  liteRuns: { total: number; suggested: number }
  /** Fast-approval outcomes and observed misses after a ready verdict. */
  fastApproval?: { ready: number; closerLook: number; readyEscalations: number; readyMisses: number }
  escalations: {
    /** Deeper runs that followed a Lite run. */
    total: number
    /** Of those, ones whose Lite report suggested a deeper level. */
    suggested: number
    sameHead: number
    /** The deeper runs' findings on lines Lite covered, by category. */
    onCovered: ByCategory
    /** Blockers and Should fixes among them. */
    misses: number
    items: { repository: string; lite: string; run: string; level: string; sameHead: boolean; suggested: boolean; onCovered: ByCategory; misses: number }[]
  }
}

/** The `lite` block of the stats export, from the exported runs. */
export function liteStats(runs: LiteRunInput[]): LiteStats {
  const routed = { total: 0, ...byLevel() }
  const overridden = { total: 0, ...byLevel() }
  const liteRuns = { total: 0, suggested: 0 }
  const escalations: LiteStats['escalations'] = { total: 0, suggested: 0, sameHead: 0, onCovered: byCategory(), misses: 0, items: [] }
  const fastApproval = { ready: 0, closerLook: 0, readyEscalations: 0, readyMisses: 0 }
  let recorded = 0
  for (const run of runs) {
    if (!run.routing) continue
    recorded++
    const counts = run.routing.source === 'automatic' ? routed : overridden
    counts.total++
    if (Object.hasOwn(counts, run.level) && run.level !== 'total') counts[run.level as ReviewLevel]++
    if (run.level === 'lite') {
      liteRuns.total++
      if (run.liteSuggestion) liteRuns.suggested++
      if (run.routing.source === 'automatic') {
        if (run.fastApproval === 'ready') fastApproval.ready++
        if (run.fastApproval === 'closer-look') fastApproval.closerLook++
      }
    }
    const up = run.escalates
    if (!up) continue
    escalations.total++
    if (up.liteSuggestion) escalations.suggested++
    if (up.sameHead) escalations.sameHead++
    for (const category of CATEGORIES) escalations.onCovered[category] += up.onCovered[category]
    escalations.misses += up.misses
    if (up.readyMisses !== undefined) {
      fastApproval.readyEscalations++
      fastApproval.readyMisses += up.readyMisses
    }
    escalations.items.push({
      repository: run.repository, lite: up.run, run: run.id, level: run.level, sameHead: up.sameHead,
      suggested: up.liteSuggestion !== null, onCovered: { ...up.onCovered }, misses: up.misses,
    })
  }
  return {
    runs: { recorded, unrecorded: runs.length - recorded }, routed, overridden, liteRuns, escalations,
    ...(fastApproval.ready || fastApproval.closerLook || fastApproval.readyEscalations ? { fastApproval } : {}),
  }
}

/** A deeper run's findings on lines its Lite run covered, by category, and the misses among them. */
export function findingsOnCovered(covered: Coverage, findings: { category: string; path: string | null; startLine: number | null; endLine: number | null }[]) {
  const onCovered = byCategory()
  for (const finding of findings) {
    if (Object.hasOwn(onCovered, finding.category) && covers(covered, finding.path, finding.startLine, finding.endLine)) {
      onCovered[finding.category as keyof ByCategory]++
    }
  }
  return { onCovered, misses: MISS_CATEGORIES.reduce((n, c) => n + onCovered[c], 0) }
}
