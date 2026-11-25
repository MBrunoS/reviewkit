/**
 * What routing counts in a diff (#120). A raw `--unified=0` hunk count made
 * two edits one unchanged line apart two locations, so many small edits in
 * one file routed Deep. Routing counts change regions instead, and names the
 * signals it decided on.
 *
 *   changeRegions   one file's hunks merged when they're close together
 *   nonTrivialLines changed lines that aren't blank or comment-only
 *   changeSignals   files, regions, renames and lines for a whole diff
 *
 * Pure: hunks in, counts out.
 */
import type { Hunk } from './lite-misses'
import type { MechanicalChanges } from './mechanical'

/** Hunks at most this many lines apart in the same file are one change region. */
export const REGION_GAP = 10
/** The most change regions one file contributes: many edits in one file aren't breadth. */
export const REGION_CAP = 4

export interface ChangeSignals {
  /** Routed files with a change outside a collapsed rename. */
  files: number
  /** Change regions in those files, at most REGION_CAP per file. A file changed without a hunk is one region. */
  regions: number
  /** Collapsed mechanical renames (#76), one change each. */
  renames: number
  /** Changed lines outside collapsed renames that aren't blank or comment-only. */
  lines: number
  /** Files that had more than REGION_CAP regions. */
  capped: number
}

/** Hunks in order, merged while the next starts within REGION_GAP lines of where the last ended (head side). */
export function changeRegions(hunks: Pick<Hunk, 'newStart' | 'newCount'>[]): number {
  let regions = 0
  let end = -Infinity
  for (const hunk of [...hunks].sort((a, b) => a.newStart - b.newStart)) {
    if (hunk.newStart - end > REGION_GAP) regions++
    // A hunk that only removes lines sits after line newStart.
    end = Math.max(end, hunk.newStart + Math.max(hunk.newCount, 1) - 1)
  }
  return regions
}

/**
 * A line that is only a comment, or a comment's continuation: `//`, `/*`,
 * ` * `, `*\/`, `# ` (not `#include` or `#!`), `-- ` and `<!--`. Lint and
 * type-check directives (`// @ts-ignore`, `# noqa`, `// eslint-disable`)
 * change what runs, so they count.
 */
const COMMENT = /^\s*(?:\/\/|\/\*|\*\/|\*(?:\s|$)|#(?:\s|$)|--(?:\s|$)|<!--|-->)/
const DIRECTIVE = /@ts-|eslint|prettier-ignore|biome-ignore|istanbul|c8 ignore|noqa|type:\s*ignore|pragma|go:[a-z]|nolint|rubocop|pylint|mypy|@flow/i

export const trivialLine = (line: string): boolean => !line.trim() || (COMMENT.test(line) && !DIRECTIVE.test(line))

export const nonTrivialLines = (hunks: Pick<Hunk, 'removed' | 'added'>[]): number =>
  hunks.reduce((n, hunk) => n + [...hunk.removed, ...hunk.added].filter((line) => !trivialLine(line)).length, 0)

/** The signals routing decides on, from mechanicalChanges' files left open and its collapsed renames. */
export function changeSignals(changes: Pick<MechanicalChanges, 'open' | 'groups'>): ChangeSignals {
  let regions = 0
  let capped = 0
  for (const { hunks } of changes.open) {
    const count = hunks.length ? changeRegions(hunks) : 1
    if (count > REGION_CAP) capped++
    regions += Math.min(count, REGION_CAP)
  }
  return {
    files: changes.open.length,
    regions,
    renames: changes.groups.filter((group) => !group.boundary).length,
    lines: nonTrivialLines(changes.open.flatMap(({ hunks }) => hunks)),
    capped,
  }
}
