/**
 * What routing counts in a diff (#120). A raw `--unified=0` hunk count made
 * two edits one unchanged line apart two locations, so many small edits in
 * one file routed Deep. Routing counts change regions instead, sized by
 * their lines, and names the signals it decided on.
 *
 *   changeRegions   one file's hunks merged when they're close together,
 *                   a big region counted once per REGION_LINES lines
 *   nonTrivialLines changed lines that aren't blank or comment-only
 *   changeSignals   files, regions, renames and lines for a whole diff
 *
 * Pure: hunks in, counts out.
 */
import type { Hunk } from './lite-misses'
import type { MechanicalChanges } from './mechanical'

/** Hunks at most this many lines apart in the same file are one change region. */
export const REGION_GAP = 10
/**
 * A region counts once per this many non-trivial changed lines, so a dense
 * rewrite merged into one region still counts as several. 40 changed lines
 * is about 20 lines edited in place: one function body.
 */
export const REGION_LINES = 40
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

type RegionHunk = Pick<Hunk, 'newStart' | 'newCount' | 'removed' | 'added'>

/**
 * Hunks in order, merged while the next starts within REGION_GAP lines of
 * where the last ended (head side). Each merged region counts once per
 * REGION_LINES non-trivial lines, and at least once.
 */
export function changeRegions(hunks: RegionHunk[]): number {
  let regions = 0
  let end = -Infinity
  let lines = 0
  const close = () => { if (end > -Infinity) regions += Math.max(1, Math.ceil(lines / REGION_LINES)) }
  for (const hunk of [...hunks].sort((a, b) => a.newStart - b.newStart)) {
    if (hunk.newStart - end > REGION_GAP) {
      close()
      lines = 0
    }
    lines += nonTrivialLines([hunk])
    // A hunk that only removes lines sits after line newStart.
    end = Math.max(end, hunk.newStart + Math.max(hunk.newCount, 1) - 1)
  }
  close()
  return regions
}

/**
 * Lines that hold nothing but a comment: `// …`, `/* … *\/` with nothing
 * after it, a lone `*\/`, `# …`, `-- …` and `<!-- … -->`. A ` * …` line
 * counts as a comment only inside a block comment this list of lines opened,
 * or when it is a bare `*` or a JSDoc tag (`* @param`): elsewhere it may be
 * multiplication. C preprocessor lines (`# ifdef`) aren't comments. Lint and
 * type-check directives (`// @ts-ignore`, `# noqa`, `// eslint-disable`)
 * change what runs, so they count.
 */
const LINE_COMMENT = /^\s*(?:\/\/|#(?:\s|$)(?!\s*(?:if|ifdef|ifndef|else|elif|endif|define|undef|include|import|pragma|error|warning|line)\b)|--(?:\s|$))/
const BLOCK_WHOLE = /^\s*\/\*(?:(?!\*\/).)*(?:\*\/\s*)?$/
const HTML_WHOLE = /^\s*<!--(?:(?!-->).)*(?:-->\s*)?$/
const CLOSE_ONLY = /^\s*(?:\*\/|-->)\s*$/
const STAR_ALONE = /^\s*\*(?:\s*$|\s+@\w)/
const DIRECTIVE = /@ts-|eslint|prettier-ignore|biome-ignore|istanbul|c8 ignore|noqa|type:\s*ignore|pragma|go:[a-z]|nolint|rubocop|pylint|mypy|@flow/i

/** Which of these consecutive lines are blank or comment-only, following block comments they open. */
export function trivialLines(lines: string[]): boolean[] {
  let inBlock = false
  return lines.map((line) => {
    const trimmed = line.trim()
    if (!trimmed) return true
    if (DIRECTIVE.test(line)) return false
    if (inBlock) {
      const at = line.indexOf('*/')
      if (at < 0) return true
      inBlock = false
      return !line.slice(at + 2).trim()
    }
    if (BLOCK_WHOLE.test(line)) {
      inBlock = !line.includes('*/', line.indexOf('/*') + 2)
      return true
    }
    return LINE_COMMENT.test(line) || HTML_WHOLE.test(line) || CLOSE_ONLY.test(line) || STAR_ALONE.test(line)
  })
}

/** One line on its own: a ` * ` continuation is code unless it is bare or a JSDoc tag. */
export const trivialLine = (line: string): boolean => trivialLines([line])[0]

export const nonTrivialLines = (hunks: Pick<Hunk, 'removed' | 'added'>[]): number =>
  hunks.reduce((n, hunk) => n + [hunk.removed, hunk.added].reduce((m, lines) => m + trivialLines(lines).filter((t) => !t).length, 0), 0)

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
