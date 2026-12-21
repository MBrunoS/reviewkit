/**
 * One finding as Markdown: what the TUI copies (`c` on Findings) and what
 * `reviewkit post <run> <finding-id>…` posts (#158), from one renderer.
 *
 * Loaded by the TUI too: it must not import cli.ts.
 */
import type { Review } from './check-review'
import { codeSpan } from './markdown'

export type ReviewFinding = Review['findings'][number]

/** A 1-based line number, or 1 for anything that isn't one. */
export const lineOf = (line: unknown): number => (typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : 1)

/** Where a finding points, when it points at code (a scope finding doesn't). */
export function locationOf(finding: ReviewFinding): { path: string; line: number } | undefined {
  return 'path' in finding && finding.path ? { path: finding.path, line: lineOf(finding.startLine) } : undefined
}

export const locationText = (at: { path: string; line?: number } | undefined): string => (at ? `${at.path}:${at.line ?? 1}` : '')

export const titleOf = (finding: ReviewFinding): string => finding.title ?? finding.rule

/** `H` → `high`: a finding's risk as a word. */
export const riskWord = (risk: string): string => ({ H: 'high', M: 'medium', L: 'low' } as Record<string, string>)[risk] ?? risk

/**
 * `Should fix · high risk`: a finding's category and risk, the line above its
 * title. A finding of a stack review names its PR after them: `Should fix · high risk · PR #12`.
 */
export const findingKind = (finding: Pick<ReviewFinding, 'category' | 'risk'> & { pullRequest?: number }): string =>
  `${finding.category} · ${riskWord(finding.risk)} risk${finding.pullRequest === undefined ? '' : ` · PR #${finding.pullRequest}`}`

/** Where a finding points, as `path:line` or `path:start-end`; undefined for one that doesn't point at code. */
export function rangeText(at: { path?: string; startLine?: unknown; endLine?: unknown }): string | undefined {
  if (!at.path) return undefined
  const start = lineOf(at.startLine)
  const end = typeof at.endLine === 'number' && Number.isInteger(at.endLine) && at.endLine > start ? at.endLine : start
  return end > start ? `${at.path}:${start}-${end}` : `${at.path}:${start}`
}

export type FindingLabel = 'What' | 'Why' | 'Where' | 'Fix' | 'Evidence'

/**
 * A finding's labelled lines in reading order: What (what is wrong), Why (why
 * it matters), Where, Fix, then Evidence (its text, then its kind). A line
 * whose field is empty is left out. The TUI's details and every Markdown copy
 * read them from here, so they keep one order.
 */
export function findingLines(finding: ReviewFinding): { label: FindingLabel; text: string }[] {
  const where = 'path' in finding ? rangeText(finding) : undefined
  const lines: { label: FindingLabel; text: string }[] = []
  if (finding.what?.trim()) lines.push({ label: 'What', text: finding.what.trim() })
  if (finding.reason?.trim()) lines.push({ label: 'Why', text: finding.reason.trim() })
  if (where) lines.push({ label: 'Where', text: where })
  if (finding.fix?.trim()) lines.push({ label: 'Fix', text: finding.fix.trim() })
  if (finding.evidence.text.trim()) lines.push({ label: 'Evidence', text: `${finding.evidence.text.trim()} (${finding.evidence.kind})` })
  return lines
}

/** One labelled line of a finding as a Markdown list item: `- **Where:** \`src/a.ts:12\``. */
export const findingLineMarkdown = ({ label, text }: { label: string; text: string }): string =>
  `- **${label}:** ${label === 'Where' ? codeSpan(text) : text}`

/**
 * One finding as Markdown: its category and risk, a blank line (so the two
 * stay apart as paragraphs), its title in bold, then
 * What, Why, Where, Fix and Evidence as a list. It stands alone: no run, no
 * history, so it reads the same pasted anywhere or posted on the PR.
 */
export function findingText(finding: ReviewFinding): string {
  return [findingKind(finding), '', `**${titleOf(finding)}**`, ...findingLines(finding).map(findingLineMarkdown)].join('\n')
}
