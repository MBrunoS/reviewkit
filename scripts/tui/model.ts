/**
 * The report browser's view model: a finished review (review.json, or the
 * review the state database keeps for it) turned into the rows each tab draws.
 * Pure: no terminal, no database. It never reads report.md.
 */
import type { Review } from '../review/check-review'
import type { TargetFinding } from '../review/lifecycle'
import type { ManualCheck } from '../review/manual-checklist'
import { reviewReportProfile } from '../review/profiles'
import { READING_GROUPS } from '../review/reading-guide'
import { outcomeOf, OUTCOME_WORDS, type Outcome, type TestingCase } from '../review/testing-report'

export type { Review }
export type ReviewFinding = Review['findings'][number]
export type GuideEntry = NonNullable<Review['readingGuide']>[number]

/** The reviewer's decision on a finding, as `finding status` reports it. */
export interface Mark {
  decision: 'filed' | 'dismissed'
  kind?: string
  reason?: string
  /** Who recorded it and when (actions.ts): absent for decisions recorded before #158. */
  by?: { via: string; at: string }
}

export const SECTIONS = [
  { name: 'Blockers', categories: ['Blocker'] },
  { name: 'Should fix', categories: ['Should fix'] },
  { name: 'Also noted', categories: ['Test improvement', 'Follow-up'] },
] as const
export type SectionName = (typeof SECTIONS)[number]['name']

export const GROUPS = READING_GROUPS

/** How a review is laid out, by the report profile its review.json records: findings by category, or cases tried and handed off. */
export const layoutOf = (review: Pick<Review, 'purpose' | 'level'>): 'findings' | 'cases' => reviewReportProfile(review).view.layout

/** Findings in display order (Blockers, Should fix, Also noted), so a cursor index maps to one finding. */
export function orderedFindings(review: Review): ReviewFinding[] {
  return SECTIONS.flatMap((section) => review.findings.filter((f) => (section.categories as readonly string[]).includes(f.category)))
}

export function sectionOf(finding: ReviewFinding): SectionName {
  return SECTIONS.find((section) => (section.categories as readonly string[]).includes(finding.category))!.name
}

/** A 1-based line number, or 1 for anything that isn't one. */
export const lineOf = (line: unknown): number => (typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : 1)

/** Where a finding points, when it points at code (a scope finding doesn't). */
export function locationOf(finding: ReviewFinding): { path: string; line: number } | undefined {
  return 'path' in finding && finding.path ? { path: finding.path, line: lineOf(finding.startLine) } : undefined
}

export const locationText = (at: { path: string; line?: number } | undefined): string => (at ? `${at.path}:${at.line ?? 1}` : '')

export const titleOf = (finding: ReviewFinding): string => finding.title ?? finding.rule

export const disputed = (finding: ReviewFinding): boolean =>
  'verification' in finding && finding.verification?.outcome === 'disputed'

export type Tone = 'bad' | 'warn' | 'good'

/** The verdict, first thing on screen: what to do with the change, then the counts. */
export function verdictOf(review: Review): { text: string; tone: Tone } {
  // A report without a findings verdict (a QA run's) says its own outcome.
  const outcome = reviewReportProfile(review).view.outcome?.(review)
  if (outcome) return { text: outcome.text, tone: outcome.failed ? 'bad' : 'good' }
  const counts = review.verdict.counts
  const also = (counts['Test improvement'] ?? 0) + (counts['Follow-up'] ?? 0)
  const tally = `${counts.Blocker} blocker${counts.Blocker === 1 ? '' : 's'} · ${counts['Should fix']} should fix · ${also} also noted · risk ${review.verdict.risk}`
  if (review.verdict.blocking) return { text: `Request changes · ${tally}`, tone: 'bad' }
  if (counts['Should fix']) return { text: `Ask before approving · ${tally}`, tone: 'warn' }
  return { text: `Nothing blocks · ${tally}`, tone: 'good' }
}

/** "PR #7", "commit 0123456789ab", … */
export function subjectText(review: Review): string {
  const { kind = 'pullRequest', pullRequest, base, head } = review.subject
  const short = (sha: string) => sha.slice(0, 12)
  switch (kind) {
    case 'pullRequest': return `PR #${pullRequest}`
    case 'commit': return `commit ${short(head)}`
    case 'range': return `range ${short(base)}..${short(head)}`
    case 'uncommitted': return 'uncommitted changes'
  }
}

export function guideEntries(review: Review): GuideEntry[] {
  const guide = review.readingGuide ?? []
  return GROUPS.flatMap((group) => guide.filter((entry) => entry.group === group))
}

export interface HandoffCase { item: TestingCase; outcome: Outcome; word: string }

/** The QA hand-off: cases by risk with what probing them showed, then the checks left for a person. */
export function handoff(review: Review): { cases: HandoffCase[]; checks: ManualCheck[] } {
  const checks = review.manualChecks ?? []
  const order = ['H', 'M', 'L']
  const cases = [...(review.testing?.cases ?? [])].sort((a, b) => order.indexOf(a.risk) - order.indexOf(b.risk))
  return { cases: cases.map((item) => ({ item, outcome: outcomeOf(item, checks), word: OUTCOME_WORDS[outcomeOf(item, checks)] })), checks }
}

export const howTested = (item: TestingCase): string =>
  item.probe !== 'notProbed' ? 'Probe on the local app' : item.manualCheck ? `By hand (${item.manualCheck})` : 'Not tested'

/** Cut to `width` columns, ending in an ellipsis when cut. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return ''
  if (text.length <= width) return text
  return width === 1 ? '…' : `${text.slice(0, width - 1)}…`
}

/** Word-wrap to `width` columns; a word longer than a line is cut across lines. */
export function wrap(text: string, width: number): string[] {
  const size = Math.max(1, width)
  const lines: string[] = []
  for (const paragraph of text.replace(/\t/g, ' ').split('\n')) {
    let line = ''
    for (const word of paragraph.split(' ').filter(Boolean)) {
      let rest = word
      while (rest.length > size) {
        if (line) { lines.push(line); line = '' }
        lines.push(rest.slice(0, size))
        rest = rest.slice(size)
      }
      if (!line) line = rest
      else if (line.length + 1 + rest.length <= size) line += ` ${rest}`
      else { lines.push(line); line = rest }
    }
    lines.push(line)
  }
  return lines
}

/** Whether `query` (case-insensitive) occurs in any of `texts`. An empty query matches everything. */
export function matches(query: string, ...texts: (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase()
  return !q || texts.some((text) => text?.toLowerCase().includes(q))
}

/** Whole escape sequences: CSI (colours, cursor moves, clears), OSC (hyperlinks, clipboard, titles), DCS/SOS/PM/APC strings, and two-byte escapes. */
const ESCAPE_SEQUENCE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)?|[PX^_][^\u001B]*(?:\u001B\\)?|[ -/]*[0-~])/g
/** Every C0 and C1 control character but newline and tab, and DEL: what's left of a sequence, or a lone control. */
const CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g
/** Invisible format characters (Unicode Cf) that reorder or hide text: bidi overrides and isolates, zero-width characters, the BOM. */
const FORMAT = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g

/**
 * Text from a review, the state database, a path or an error, made safe to
 * draw: escape sequences, control characters and invisible format characters removed, so review text can't
 * colour, hide, link, clear or write to the clipboard of the reader's terminal.
 */
export const safeText = (text: string): string => text.replace(ESCAPE_SEQUENCE, '').replace(CONTROL, '').replace(FORMAT, '')

/** safeText on every string in `value`: objects, arrays and maps, keys included. */
export function sanitize<T>(value: T): T {
  if (typeof value === 'string') return safeText(value) as T
  if (Array.isArray(value)) return value.map(sanitize) as T
  if (value instanceof Map) return new Map([...value].map(([k, v]) => [sanitize(k), sanitize(v)])) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [sanitize(k), sanitize(v)])) as T
  return value
}

/** One finding as Markdown: its title, risk and place, then its evidence, why and fix. What `c` copies on Findings. */
export function findingMarkdown(finding: ReviewFinding, mark?: Mark): string {
  const at = locationOf(finding)
  const lines = [`- **${titleOf(finding)}** (${finding.category}, risk ${finding.risk})${at ? ` \`${locationText(at)}\`` : ''}`]
  lines.push(`  - Evidence (${finding.evidence.kind}): ${finding.evidence.text}`)
  if (finding.what) lines.push(`  - Check: ${finding.what}`)
  if (finding.reason) lines.push(`  - Why: ${finding.reason}`)
  if (finding.fix) lines.push(`  - Fix: ${finding.fix}`)
  if (mark) lines.push(`  - Decision: ${mark.decision}${mark.kind ? ` (${mark.kind})` : ''}${mark.reason ? `: ${mark.reason}` : ''}`)
  return lines.join('\n')
}

/** Every finding as Markdown: the verdict, then Blockers, Should fix and Also noted. What `C` copies on Findings. */
export function findingsMarkdown(review: Review, marks: ReadonlyMap<string, Mark> = new Map()): string {
  const out = [`## Review: ${subjectText(review)}${review.title ? ` · ${review.title}` : ''}`, '', `**${verdictOf(review).text}**`]
  for (const section of SECTIONS) {
    const found = review.findings.filter((f) => (section.categories as readonly string[]).includes(f.category))
    if (!found.length) continue
    out.push('', `### ${section.name}`, '', ...found.map((f) => findingMarkdown(f, marks.get(f.findingId))))
  }
  if (!review.findings.length) out.push('', 'No findings.')
  return `${out.join('\n')}\n`
}

/**
 * A name as a label: words from camelCase, the first capitalized.
 * `verifyFindings` → `Verify findings`, `claude` → `Claude`. Names of commands
 * (`git`, `gh`) stay as they are typed.
 */
export function labelOf(name: string): string {
  if (COMMAND_NAMES.has(name) || /^[A-Z]/.test(name)) return name
  const words = name.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const COMMAND_NAMES = new Set(['git', 'gh', 'node', 'npm', 'pnpm'])

/** A finding of a target merged across its runs (source.ts MergedFinding): its lifecycle, and the details its last run gives. */
export type MergedLike = TargetFinding & { detail?: ReviewFinding }

/** `117-2` → `2`: which run of its target, as the CLI numbers them. */
export const runSeq = (id: string): string => id.split('-').pop() ?? id

/** `run 2 · abc1234`: a run of a target, as a finding names it. */
export const runRef = (ref: { id: string; head: string }): string => `run ${runSeq(ref.id)} · ${ref.head.slice(0, 7)}`

export const mergedTitle = (finding: MergedLike): string => (finding.detail ? titleOf(finding.detail) : finding.rule)

/** Which run raised it: the first, and the last when another raised it again. `short`: only the first, for a row. */
export function raisedText(finding: MergedLike, short = false): string {
  const first = runRef(finding.firstRaised)
  if (short || finding.lastRaised.id === finding.firstRaised.id) return first
  return `${first}, still there in ${runRef(finding.lastRaised)}`
}

/**
 * Where a merged finding stands, as history and the Findings tab's count both
 * read it: resolved (a newer run no longer raised it), dismissed (the latest
 * decision, or a dismissal on a run from before statuses), else open (new,
 * still there, filed or unknown: what is left to do).
 */
export function findingFate(finding: Pick<MergedLike, 'status' | 'decision'>): 'open' | 'dismissed' | 'resolved' {
  if (finding.status === 'resolved') return 'resolved'
  if (finding.status === 'dismissed' || (finding.status === 'unknown' && finding.decision?.status === 'dismissed')) return 'dismissed'
  return 'open'
}

/** How many of a target's merged findings are open, dismissed and resolved (findingFate). */
export function findingCounts(findings: Pick<MergedLike, 'status' | 'decision'>[]): { open: number; dismissed: number; resolved: number } {
  const counts = { open: 0, dismissed: 0, resolved: 0 }
  for (const finding of findings) counts[findingFate(finding)]++
  return counts
}

export const resolvedText = (finding: MergedLike): string => (finding.resolvedBy ? `resolved in ${runRef(finding.resolvedBy)}` : 'resolved')

/**
 * What a run still going waits for you for, in words, or undefined while it
 * works (#153): its estimate's confirmation, closeout once it is delivered
 * ("2 issue drafts"; "closeout" when the CLI recorded no reason), or your
 * answer to a question the agent asked mid-review.
 */
export function waitsForYou(run: { state: string; waitingFor?: string; waitingReason?: string; deliveredAt?: string }): string | undefined {
  if (run.state !== 'active') return undefined
  if (run.waitingFor === 'confirmation') return run.waitingReason ?? 'confirm the estimate'
  if (run.deliveredAt) return run.waitingReason ?? 'closeout'
  if (run.waitingFor) return run.waitingReason ?? 'your answer, in the agent session'
  return undefined
}

/** Where a run stands, in a word: running, waiting for you, interrupted, finished, cancelled, expired. */
export function runState(run: { state: string; waitingFor?: string; deliveredAt?: string; disposition?: string }): string {
  if (run.state === 'active' && waitsForYou(run)) return 'waiting for you'
  if (run.state === 'active' || run.state === 'preparing') return 'running'
  if (run.state === 'abandoned') return run.disposition === 'stale' ? 'expired' : 'cancelled'
  return run.state
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `2026-11-25T13:22:26Z` → `Nov 25 13:22`, as the state database keeps it (UTC). */
export function runDate(iso: string | null): string {
  if (!iso) return '-'
  const month = MONTHS[Number(iso.slice(5, 7)) - 1] ?? iso.slice(5, 7)
  return `${month} ${Number(iso.slice(8, 10))} ${iso.slice(11, 16)}`
}

/** One merged finding as Markdown: what findingMarkdown says, then which run raised it, and whether a newer run resolved it. */
export function mergedFindingMarkdown(finding: MergedLike, mark?: Mark): string {
  const resolved = finding.status === 'resolved'
  const head = finding.detail
    ? findingMarkdown(finding.detail, mark)
    : [`- **${finding.rule}**${finding.path ? ` \`${finding.path}:${finding.startLine ?? 1}\`` : ''}`, ...(finding.evidence ? [`  - Evidence: ${finding.evidence}`] : []), ...(mark ? [`  - Decision: ${mark.decision}${mark.kind ? ` (${mark.kind})` : ''}${mark.reason ? `: ${mark.reason}` : ''}`] : [])].join('\n')
  const lines = head.split('\n')
  if (resolved) lines[0] = lines[0].replace(/^- \*\*(.*?)\*\*/, '- ~~**$1**~~ (resolved)')
  return [...lines, `  - Raised: ${raisedText(finding)}`, ...(resolved ? [`  - Resolved: ${resolvedText(finding)}`] : [])].join('\n')
}

/**
 * Every finding of a target's review as Markdown: its subject and the newest
 * finished run's verdict, then the open findings by section, then the
 * resolved ones, marked. What `C` copies on a target's Findings.
 */
export function mergedFindingsMarkdown(subject: string, review: Review | undefined, findings: MergedLike[], markOf: (finding: MergedLike) => Mark | undefined): string {
  const out = [`## Review: ${subject}${review?.title ? ` · ${review.title}` : ''}`]
  if (review && layoutOf(review) === 'findings') out.push('', `**${verdictOf(review).text}**`)
  const open = findings.filter((f) => f.status !== 'resolved')
  for (const section of SECTIONS) {
    const found = open.filter((f) => f.detail && (section.categories as readonly string[]).includes(f.detail.category))
    if (found.length) out.push('', `### ${section.name}`, '', ...found.map((f) => mergedFindingMarkdown(f, markOf(f))))
  }
  const other = open.filter((f) => !f.detail)
  if (other.length) out.push('', '### Other', '', ...other.map((f) => mergedFindingMarkdown(f, markOf(f))))
  const resolved = findings.filter((f) => f.status === 'resolved')
  if (resolved.length) out.push('', '### Resolved', '', ...resolved.map((f) => mergedFindingMarkdown(f, markOf(f))))
  if (!findings.length) out.push('', 'No findings.')
  return `${out.join('\n')}\n`
}
