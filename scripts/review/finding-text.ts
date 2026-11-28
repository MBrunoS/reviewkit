/**
 * One finding as Markdown: what the TUI copies (`c` on Findings) and what
 * `reviewkit post <run> <finding-id>…` posts (#158), from one renderer.
 *
 * Loaded by the TUI too: it must not import cli.ts.
 */
import type { Review } from './check-review'

export type ReviewFinding = Review['findings'][number]

/** A 1-based line number, or 1 for anything that isn't one. */
export const lineOf = (line: unknown): number => (typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : 1)

/** Where a finding points, when it points at code (a scope finding doesn't). */
export function locationOf(finding: ReviewFinding): { path: string; line: number } | undefined {
  return 'path' in finding && finding.path ? { path: finding.path, line: lineOf(finding.startLine) } : undefined
}

export const locationText = (at: { path: string; line?: number } | undefined): string => (at ? `${at.path}:${at.line ?? 1}` : '')

export const titleOf = (finding: ReviewFinding): string => finding.title ?? finding.rule

/** A finding's title, risk and place, then its evidence, check, why and fix, as a Markdown list item. */
export function findingText(finding: ReviewFinding): string {
  const at = locationOf(finding)
  const lines = [`- **${titleOf(finding)}** (${finding.category}, risk ${finding.risk})${at ? ` \`${locationText(at)}\`` : ''}`]
  lines.push(`  - Evidence (${finding.evidence.kind}): ${finding.evidence.text}`)
  if (finding.what) lines.push(`  - Check: ${finding.what}`)
  if (finding.reason) lines.push(`  - Why: ${finding.reason}`)
  if (finding.fix) lines.push(`  - Fix: ${finding.fix}`)
  return lines.join('\n')
}
