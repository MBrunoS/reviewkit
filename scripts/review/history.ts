import { readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { UsageSample } from './depth'

export const REVIEW_SNAPSHOT = 'last-review.json'
export const CURRENT_USAGE = 'usage-current.json'
/** Which head `report.md` was drafted for: written when the draft passes `check-report`. */
export const REPORT_HEAD = 'report-head.json'

export interface ReviewSnapshot {
  base: string
  head: string
  plan: string
  explanation: string
  report: string
  usage?: UsageSample
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return undefined
    throw error
  }
}

export function writeJson(path: string, data: unknown) {
  const temporary = `${path}.${randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n')
  renameSync(temporary, path)
}

const reportHash = (ws: string) => {
  try {
    return createHash('sha256').update(readFileSync(join(ws, 'report.md'))).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * Record that `report.md` was drafted for the head the workspace was built at.
 * Refuses (returns an error) to move an unchanged report from an earlier head
 * to this one: that's the old review, not a draft of this head.
 */
export function bindReport(ws: string): string | null {
  const head = readJson<{ head?: string }>(join(ws, 'meta.json'))?.head
  if (!head) return null
  const bound = readJson<{ head?: string; sha256?: string }>(join(ws, REPORT_HEAD))
  const sha256 = reportHash(ws)
  if (bound?.head && bound.head !== head && bound.sha256 && bound.sha256 === sha256) {
    return `report.md is unchanged since it was drafted for ${bound.head.slice(0, 12)}; the workspace is now at ${head.slice(0, 12)}. Review this head instead of re-checking the old report`
  }
  writeJson(join(ws, REPORT_HEAD), { head, sha256 })
  return null
}

/**
 * Why `report.md` doesn't belong to the workspace's current head, or `null` if it does.
 * A report left from an earlier head (the review finished, then `reviewkit context`
 * ran again for new commits) must never be finished or saved as that new head's review.
 */
export function reportHeadProblem(ws: string): string | null {
  const head = readJson<{ head?: string }>(join(ws, 'meta.json'))?.head
  if (!head) return null
  const bound = readJson<{ head?: string }>(join(ws, REPORT_HEAD))?.head
  if (bound === head) return null
  return bound
    ? `report.md was drafted for ${bound.slice(0, 12)}, but the workspace is now at ${head.slice(0, 12)} (reviewkit context ran again). Review this head again instead of finishing the old report`
    : `report.md was never checked as a draft at ${head.slice(0, 12)}, so it may be left from an earlier head. Review this head again instead of finishing the old report`
}

/** Usage samples of past reviews in this checkout, one per PR; `except` leaves one PR out. */
export function usageHistory(reviewDir: string, except?: number): UsageSample[] {
  let entries
  try {
    entries = readdirSync(reviewDir, { withFileTypes: true })
  } catch {
    return [] // no review has run here yet
  }
  return entries.flatMap((entry) => {
    if (!entry.isDirectory() || !/^pr-\d+$/.test(entry.name) || entry.name === `pr-${except}`) return []
    const sample = readJson<ReviewSnapshot>(join(reviewDir, entry.name, REVIEW_SNAPSHOT))?.usage
    return sample && sample.diffBytes >= 0 && sample.inputTokens > 0 ? [sample] : []
  })
}
