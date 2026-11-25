import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import versionInfo from '../../package.json'
import { usageError, type Args } from './args'
import { copiedTextProblem, gapLinks, GITHUB_ORIGIN, isGap, isTrivialReport, markdownProblems, removedBehaviourVerdicts, citationsOf, subjectFromIntent, titleOf } from './check-report'
import { completeSpec, hasStructuredReview, reviewProblems, SUBJECT_KINDS, subjectLabel, verdictOf, type CodeFinding, type Review } from './check-review'
import { isTestingRun } from './testing'
import { isTestingReview, renderTestingReview, testingReportProblems, type TestingCase } from './testing-report'
import { isPrTarget, kindOf, short } from './target'
import { CATEGORIES, FINDING_STAGES, RISKS, findingsOf, type Finding, type FindingStage } from './findings'
import { openRun } from './run-context'
import { scopeFinding, SCOPE_UNKNOWN } from './scope'
import { mutationStage, runVerificationModels, runVerifyStage, ultraVerification, type Host } from './settings'
import { budgetNote, budgetRowOf, tokensOf } from './budget'
import { uncheckedOf } from './evidence'
import { enabledLenses } from './ultra-lenses'
import { buildReadingGuide, guideConcerns, guideLocation, guideMarkdown, orderExplanation, readingFiles, type ReadingEntry, type ReadingFile } from './reading-guide'
import { carryChecklist, checklistMarkdown, updateChecklistResults, checklistProblems, checklistResults, manualCheckProblems, pendingChecks, type ManualCheck } from './manual-checklist'
import { completeReview, SCOPE_TEXT, summaryMarkdown } from './review-content'
import { isStoredLevel } from './depth'
import { FAST_APPROVAL_HEADING, fastApprovalForRun, fastApprovalInput, fastApprovalLine } from './fast-approval'
import type { MechanicalSummary, RenameGroup } from './mechanical'
import { getRun, projectConfigOf, recordArtifacts, reviewRecordOf, saveReviewRecord, stagesOf, transaction, type Db, type RenderableReview, type Run, type ReviewRecord, type RunExclusions } from './state'
import { COMMENTS_FILE, NON_FINDINGS_FILE, settledProblems, type SettledNote, type SettledRef, type SettledSources } from './settled'
import { inVerificationScope, isVerificationClaim, knownSourceModels, readVerification, selectVerificationBatch, verificationCandidate, verificationExclusions } from './verification'

interface FindingProse {
  title?: string
  what?: string
  reason?: string
  fix?: string
  draft?: string
  evidenceKind?: 'claim' | 'proof' | 'red-green'
  sourceModels?: string[]
  /** The stages that raised the finding (FINDING_STAGES). */
  sourceStages?: string[]
  /** 1-based rows of explain.md's "Removed behaviour" table that this finding covers. */
  removedBehaviour?: number[]
  /** "Blocker" for a Should fix demoted under the proof rule. Standard verifies only these. */
  raisedAs?: 'Blocker'
  /** The review thread or non-findings entry this finding is raised again over, with new evidence (#74, #71). */
  overrides?: SettledRef
}

export interface Prose {
  summary?: string
  /** Optional explanation of attention signals, keyed by a Read closely file. Never assigns groups. */
  focusReasons?: Record<string, string>
  manualChecks?: ManualCheck[]
  header?: string
  /** Structured observations from the opt-in Lite pass. */
  liteChecks?: unknown
  notes?: string
  /** Questions raised by comparing the two Ultra explanations. */
  explainerDisagreements?: string[]
  usage?: string
  confirmedBy?: string
  humanResults?: string
  models?: Record<string, string>
  provenance?: Review['provenance']
  details?: Record<string, FindingProse>
  /** Points not raised again because a review thread or non-findings entry settles them: listed under Also noted. */
  settled?: SettledNote[]
  trivial?: string
  /** A testing run's cases (testing-report.ts). */
  cases?: TestingCase[]
}

/**
 * The report's focusReasons, checked against the reading guide. A reason must name a changed file and
 * be one standalone line. Groups follow stage outputs (explain's Removed behaviour verdicts, #121),
 * which can change after the reason was written, so a reason for a file no longer under Read closely
 * is dropped and returned in `dropped` rather than refused.
 */
export function focusReasonsFor(value: unknown, guide: Pick<ReadingEntry, 'path' | 'group'>[]): { reasons: Record<string, string>; dropped: string[] } {
  const fix = 'focusReasons must map Read closely paths to non-empty, standalone reasons (at most 500 characters)'
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(fix)
  const entries = Object.entries(value)
  const bad = entries.find(([path, reason]) => !guide.some((f) => f.path === path) ||
    typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\r\n]/.test(reason) || copiedTextProblem(reason))
  if (bad) throw new Error(`${fix}; ${guide.some((f) => f.path === bad[0]) ? 'fix the reason for' : 'not a changed file:'} ${JSON.stringify(bad[0])}`)
  const close = (path: string) => guide.some((f) => f.path === path && f.group === 'Read closely')
  return {
    reasons: Object.fromEntries(entries.filter(([path]) => close(path))) as Record<string, string>,
    dropped: entries.filter(([path]) => !close(path)).map(([path]) => path),
  }
}

/**
 * The report-prose.json fields a review stage writes, and those of each
 * `details` entry. The report and Lite skills spell them out, so a stage never
 * reads this file or the docs to learn the shape (#86).
 */
export const PROSE_FIELDS = ['summary', 'focusReasons', 'manualChecks', 'header', 'notes', 'details', 'settled', 'explainerDisagreements', 'usage', 'trivial'] as const
export const FINDING_PROSE_FIELDS = ['title', 'what', 'reason', 'fix', 'draft', 'evidenceKind', 'sourceModels', 'sourceStages', 'removedBehaviour', 'raisedAs', 'overrides'] as const

/** What a Standard review leaves to Deep beyond its skipped stages (#61). The `Skipped:` line still lists those. */
export const STANDARD_NOTE = 'Standard review: the explanation covers removed behaviour, the stated claims and the diff signals, not every hunk, and verification checks only Blockers demoted for want of proof.'

/**
 * A line that says there is nothing: `none`, `_none_`, `None.`, `(none — nothing
 * outside scope)`, `_(none: …)_`, `None — …`, `n/a`, `Nothing to add.`, `No risks
 * past scope.` "None of the callers…" and "No retry on timeout" are reasons.
 */
export function isNoneNote(line: string): boolean {
  const text = line.replace(/^[\s_*`]+|[\s_*`]+$/g, '')
  return /^\(\s*(?:none|nothing|n\/a)\b/i.test(text) || /^(?:none|n\/a)(?:[\s.:;,!—–-]*$|\s*[:—–-]|\s*\()/i.test(text)
    // "Nothing to add.", "No risks past scope." — but "No retry on timeout" names a risk.
    || /^nothing\b/i.test(text) || /^no (?:further |other |additional |more )?(?:risks?|leads?|concerns?|items?|issues?)\b/i.test(text)
}

/** The lines under a stage output's `## Needs Deep`, without bullets, none-notes or closing punctuation. */
export function needsDeep(text = ''): string[] {
  return /^## Needs Deep\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1]
    .split(/\r?\n/).map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter((line) => line && !isNoneNote(line))
    // The renderer ends the joined reasons with its own period.
    .map((line) => line.replace(/[\s.;:,]+$/, '')) ?? []
}

const readIfThere = (path: string): string | undefined => existsSync(path) ? readFileSync(path, 'utf8') : undefined

/** Who wrote each `## Needs Deep` a Standard run reads, in the order the report lists them. */
const NEEDS_DEEP_BY: { stage: 'plan' | 'explain' | 'audit'; who: string }[] = [
  { stage: 'plan', who: 'the planner' }, { stage: 'explain', who: 'the explainer' }, { stage: 'audit', who: 'the audit' },
]

/**
 * Why a Standard review should be rerun at Deep: a Blocker, removed behaviour
 * not fully replaced, or a `## Needs Deep` line in plan.md, explain.md or
 * audit.md. Empty when nothing in the run calls for more. A string is explain.md.
 */
export function deepReasons(blockers: number, gaps: number, outputs: string | Partial<Record<'plan' | 'explain' | 'audit', string>> = {}): string[] {
  const texts = typeof outputs === 'string' ? { explain: outputs } : outputs
  return [
    ...(blockers ? [`${blockers} blocker${blockers === 1 ? '' : 's'}`] : []),
    ...(gaps ? [`${gaps} removed behaviour not fully replaced`] : []),
    ...NEEDS_DEEP_BY.flatMap(({ stage, who }) => needsDeep(texts[stage]).map((line) => `${who} flagged: ${line}`)),
  ]
}

/** The "Deep suggested" header line, or null when nothing calls for Deep. */
export function deepSuggestion(reasons: string[]): string | null {
  return reasons.length ? `Deep suggested: ${plain(reasons.join('; '))}. Rerun with --deep for per-hunk explanation, nearby search and verification of every claim.` : null
}

/** The header line for stages their spec routed to a subagent that the coordinator ran inline, with why (#86). */
export function inlineNote(stages: { stage: string; inlineReason?: string | null }[]): string {
  const inline = stages.filter((row) => row.inlineReason)
  return inline.length ? `Ran inline instead of in a subagent: ${inline.map((row) => `${row.stage} (${plain(row.inlineReason!)})`).join(', ')}` : ''
}
const SECTIONS = ['Blockers', 'Should fix', 'Test improvements', 'Follow-ups']
const CAPS = [Infinity, 5, 3, 3]
const HEADLESS_NOTE = 'Headless Phase A · Advisory AI review'
/** Summarize the pinned mutation result without copying runner output into the report. */
function mutationNote(run: Run, ws: string): string {
  if (run.level !== 'ultra') return ''
  const stage = mutationStage(run)
  if (!stage.run) return `Mutation check: skipped (${stage.reason ?? 'disabled'})`
  try {
    const result = JSON.parse(readFileSync(join(ws, 'mutation-check.json'), 'utf8'))
    if (result.base === run.base && result.head === run.head && !result.failed) {
      if (result.applicable === false) return 'Mutation check: no eligible test or mutation ran'
      const { ran, skippedByCap, skippedByTime, verdicts } = result
      const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      if ([ran, skippedByCap, skippedByTime].every(isCount) && Array.isArray(verdicts)) {
        const survived = verdicts.filter((item) => item?.verdict === 'survived').length
        return `Mutation check: ${ran} ran, ${survived} survived, ${skippedByCap} skipped by count limit, ${skippedByTime} skipped by time limit`
      }
    }
  } catch {
    // A check that failed before publishing results does not block the review.
  }
  return 'Mutation check: results unavailable'
}

/** A Lite report's header says in one line what it left out, in place of the list of skipped stages. */
export const LITE_NOTE = 'Lite review: one pass, with no revert check, verification, nearby, execute or hand-off.'
const plain = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!)
  .replace(/[\\[`*_\]]/g, '\\$&')
const generatedHeading = /^(?:#{1,6}\s+(?:Blockers|Should fix|Test improvements|Follow-ups|Also noted|What this PR does|Review coverage|Mechanical changes|Explainer disagreements)\s*$|\*\*\d+ blockers? ·)/im

function readProse(ws: string): Prose {
  const prose = JSON.parse(readFileSync(join(ws, 'report-prose.json'), 'utf8')) as Prose
  if (!prose || typeof prose !== 'object' || Array.isArray(prose)) throw new Error('report-prose.json must be an object')
  for (const field of ['summary', 'header', 'notes', 'usage', 'trivial'] as const) {
    const text = prose[field]
    if (text === undefined) continue
    if (typeof text !== 'string' || !text.trim()) throw new Error(`report-prose.json: ${field} must be non-empty text`)
    if (generatedHeading.test(text) || text.split(/\r?\n/).some((line) => FAST_APPROVAL_HEADING.test(line.trim()))) throw new Error(`report-prose.json: ${field} contains a generated report heading or verdict`)
  }
  const disagreements = prose.explainerDisagreements
  if (prose.manualChecks !== undefined) {
    const problems = manualCheckProblems(prose.manualChecks)
    if (problems.length) throw new Error(problems.join('\n'))
  }
  if (/^## (?:Check manually|On device)\s*$/m.test(prose.notes ?? '')) {
    throw new Error('write manualChecks with startingState, steps, expected and breakCondition instead of a flat manual/device list in notes')
  }
  if (disagreements !== undefined && (!Array.isArray(disagreements) || disagreements.some((line) =>
    typeof line !== 'string' || !line.trim() || line.length > 500 || /[\r\n]/.test(line) || copiedTextProblem(line)))) {
    throw new Error('report-prose.json: explainerDisagreements must be an array of non-empty, standalone reviewer questions')
  }
  if (prose.trivial && !isTrivialReport(prose.trivial)) throw new Error('the trivial report must be one Trivial: line')
  return prose
}

export function requireHumanConfirmation(ws: string, prose = readProse(ws)): void {
  if (typeof prose.confirmedBy !== 'string' || !prose.confirmedBy.trim()) {
    throw new Error('finishing a headless review requires the human reviewer’s identity (confirmedBy)')
  }
  if (typeof prose.humanResults !== 'string' || !prose.humanResults.trim()) {
    throw new Error('finishing a headless review requires the human reviewer’s results (humanResults)')
  }
}

const excerpt = (text: string) => text.trim().replace(/\s+/g, ' ')

export function checkCitations(root: string, head: string, findings: Finding[]): Map<string, string> {
  const files = new Map<string, string[]>()
  const citations = new Map<string, string>()
  for (const { findingId, path, startLine, endLine, quote } of findings) {
    const location = `${path}:${startLine}-${endLine}`
    if (!files.has(path)) {
      try {
        const blob = execFileSync('git', ['cat-file', 'blob', `${head}:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
        files.set(path, blob.replace(/\n$/, '').split('\n'))
      } catch {
        throw new Error(`${location}: cannot read the file at ${head}`)
      }
    }
    const lines = files.get(path)!
    const code = lines.slice(startLine - 1, endLine).join('\n')
    if (endLine > lines.length || !excerpt(code).includes(excerpt(quote))) {
      throw new Error(`${location}: quote does not occur in the cited range at ${head}`)
    }
    citations.set(findingId, code)
  }
  return citations
}

/**
 * Where a finding is. A GitHub permalink at the reviewed commit, unless
 * GitHub doesn't have that commit (an uncommitted snapshot, or a commit not
 * pushed yet): then `path:line` in a code span, read with
 * `git show <head>:<path>` (the report says how).
 */
function location(review: Review, { path, startLine, endLine }: CodeFinding, local: boolean): string {
  const range = startLine === endLine ? '' : `-${endLine}`
  if (local) return codeSpan(`${path}:${startLine}${range}`)
  const urlRange = range ? `-L${endLine}` : ''
  const encoded = path.split('/').map((part) => encodeURIComponent(part).replace(/\(/g, '%28').replace(/\)/g, '%29')).join('/')
  return `[${plain(path)}:${startLine}${range}](${review.subject.origin ?? GITHUB_ORIGIN}/${review.subject.repository}/blob/${review.subject.head}/${encoded}#L${startLine}${urlRange})`
}

/** Text as a Markdown code span, fenced with more backticks than it holds. */
function codeSpan(text: string): string {
  const fence = '`'.repeat(Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length)) + 1)
  return text.includes('`') ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}

/** How to read the locations of a review whose head GitHub doesn't have. */
export function localHeadNote(kind: Review['subject']['kind'], head: string): string {
  return kind === 'uncommitted'
    ? `Locations are in the uncommitted snapshot ${short(head)}, which is not on GitHub: \`git show ${short(head)}:<path>\` shows a file as reviewed, until \`reviewkit cleanup\` removes the snapshot.`
    : `Locations are at ${short(head)}, which was not on GitHub when this report was first rendered: \`git show ${short(head)}:<path>\` shows a file as reviewed.`
}

function rankedFindings(review: Review, category: Review['findings'][number]['category']) {
  return review.findings.filter((f) => f.category === category).sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk))
}

function validateRenderInputs({ review, prose }: RenderableReview): void {
  if (prose.trivial && review.findings.length) throw new Error('a trivial report cannot have findings')
  for (const [i, category] of CATEGORIES.slice(0, 2).entries()) {
    const visible = rankedFindings(review, category)
      .filter((f) => !('path' in f) || f.verification?.outcome !== 'disputed').slice(0, CAPS[i])
    for (const finding of visible) {
      if (!('path' in finding)) continue
      const { what, reason, fix } = prose.details?.[finding.findingId] ?? {}
      if (!what?.trim() || !reason?.trim() || !fix?.trim()) {
        throw new Error(`finding ${finding.findingId} needs what, reason and fix prose`)
      }
    }
  }
}

/** The run's review threads and non-findings, which report-prose.json may refer to. */
function settledSources(ws: string, target: string, subject: { origin: string; repository: string; number?: number }): SettledSources {
  return {
    ...(isPrTarget(target) && subject.number !== undefined ? { prUrl: `${subject.origin}/${subject.repository}/pull/${subject.number}` } : {}),
    ...(readIfThere(join(ws, COMMENTS_FILE)) !== undefined ? { comments: readIfThere(join(ws, COMMENTS_FILE)) } : {}),
    ...(readIfThere(join(ws, NON_FINDINGS_FILE)) !== undefined ? { nonFindings: readIfThere(join(ws, NON_FINDINGS_FILE)) } : {}),
  }
}

/** "3 files excluded from the diffs (`vendor/**`)." for a run that left files out, else undefined. */
export function exclusionNote(exclude: RunExclusions | undefined): string | undefined {
  if (!exclude?.files.length) return undefined
  const count = exclude.files.length
  return `${count} ${count === 1 ? 'file' : 'files'} excluded from the diffs (${plain(exclude.patterns.join(', '))}).`
}

/** The verdict's counts, as report.md and the closeout print them: "1 blocker · 0 should fix · 2 test improvements · 0 follow-ups". */
export function countLine(counts: Review['verdict']['counts']): string {
  const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`
  return `${n(counts.Blocker, 'blocker')} · ${counts['Should fix']} should fix · ${n(counts['Test improvement'], 'test improvement')} · ${n(counts['Follow-up'], 'follow-up')}`
}

function render({ review, title, prose, stageNotes, scopeUnknown, exclusions, localHead, mechanical, readingGuide }: RenderableReview): string {
  if (prose.trivial) {
    return prose.trivial.trim() + (scopeUnknown ? ` ${SCOPE_UNKNOWN}` : '') +
      (exclusions ? ` ${exclusions}` : '') +
      (review.mode === 'headless' ? ` ${HEADLESS_NOTE}.` : '') + '\n'
  }
  const local = localHead !== undefined || review.subject.kind === 'uncommitted'
  const { counts, blocking } = review.verdict
  const asks = counts['Should fix']
  const verdict = blocking ? 'recommend requesting changes' : asks ? `nothing blocks; **${asks} ${asks === 1 ? 'ask' : 'asks'}** before approving` : 'nothing blocks; no asks'
  const heading = `# Review: ${subjectLabel(review.subject)}, ${plain(title)}\n**${countLine(counts)}**: ${verdict}`
  const fastApproval = review.verdict.fastApproval ? fastApprovalLine(review.verdict.fastApproval) : undefined
  const verdictNotes = review.mode === 'headless' ? [HEADLESS_NOTE] : []
  const coverage: string[] = []
  for (const note of stageNotes.filter(Boolean)) {
    const affectsVerdict = note === SCOPE_UNKNOWN || /^(?:Removed behaviour|Deep suggested|Incomplete|Not checked):/.test(note)
    const target = affectsVerdict ? verdictNotes : coverage
    target.push(note)
  }
  if (exclusions) coverage.push(exclusions)
  const actionable: string[] = []
  const otherFindings: string[] = []
  const overflow: string[] = []
  for (const [i, category] of CATEGORIES.entries()) {
    const entries: string[] = []
    for (const f of rankedFindings(review, category)) {
      const code = 'path' in f
      const details: FindingProse | undefined = prose.details?.[f.findingId] ?? (!code ? SCOPE_TEXT : undefined)
      const label = plain(details?.title ?? f.rule)
      const overrides = code && prose.details?.[f.findingId]?.overrides
      // A repository path can have the same name as a transient review artifact or plan case.
      const evidence = code
        ? `${location(review, f, local)} · ${plain(f.evidence.text)}${overrides ? ` · ${overridesNote(overrides)}` : ''}`
        : plain(f.evidence.text).replaceAll('.', '\\.').replace(/\bP(?=\d{1,2}\b)/g, '&#80;')
      if (code && f.verification?.outcome === 'disputed') {
        overflow.push(`- ${category} [${f.risk}]: **Disputed** · ${label} · ${evidence} · ${plain(f.verification.reason ?? '')}`)
      } else if (entries.length >= CAPS[i]) {
        overflow.push(`- ${category} [${f.risk}]: ${label} · ${evidence}`)
      } else if (i < 2) {
        const { what = '', reason: why = '', fix = '' } = details ?? {}
        const reason = i === 0 ? 'Why this is a blocker' : 'Why ask before approving'
        entries.push([
          `- **[${f.risk}] ${label}**`,
          `  **What happens:** ${plain(what)}`,
          `  **Evidence:** ${evidence}`,
          `  **${reason}:** ${plain(why)}`,
          `  **Fix:** ${plain(fix)}`,
        ].join('\n'))
      } else {
        entries.push(`- **[${f.risk}] ${label}**: ${evidence}${details?.draft ? ` · ${details.draft}` : ''}`)
      }
    }
    if (entries.length) {
      const target = i < 2 ? actionable : otherFindings
      target.push(`## ${SECTIONS[i]}\n${entries.join('\n')}`)
    }
  }
  overflow.push(...(prose.settled ?? []).map(settledNote))
  const disagreements = prose.explainerDisagreements ?? []
  const pending = pendingChecks(prose.manualChecks)
  const sections = [
    heading, fastApproval ?? prose.header, ...verdictNotes,
    readingGuide ? guideMarkdown(readingGuide, guideLocation(review.subject, local), prose.focusReasons) + '\n\n---' : undefined,
    ...actionable,
    ...(coverage.length ? ['## Review coverage', ...coverage] : []),
    `## What this PR does\n${readingGuide ? orderExplanation(prose.summary ?? '', readingGuide) : prose.summary?.trim() ?? ''}`,
    ...otherFindings, mechanical, prose.notes, pending.length
    ? `## Check manually\n[Manual testing checklist](checklist.md): ${pending.length} checks with starting states, steps and expected results.` : undefined, disagreements.length
    ? `## Explainer disagreements\n${disagreements.map((lead) => `- ${plain(lead)}`).join('\n')}`
    : undefined, overflow.length ? `## Also noted\n${overflow.join('\n')}` : undefined, prose.usage,
  ]
  return sections.filter(Boolean).join('\n\n') + '\n'
}

const LOCATIONS_SHOWN = 10
const locations = (at: { path: string; line: number }[]) =>
  at.slice(0, LOCATIONS_SHOWN).map(({ path, line }) => codeSpan(`${path}:${line}`)).join(', ') +
  (at.length > LOCATIONS_SHOWN ? ` and ${at.length - LOCATIONS_SHOWN} more` : '')
const renameName = ({ substitutions }: RenameGroup) =>
  substitutions.slice(0, 3).map(({ from, to, count }) => `${codeSpan(`${from} → ${to}`)}${substitutions.length > 1 ? ` (${count})` : ''}`).join(', ') +
  (substitutions.length > 3 ? ` and ${substitutions.length - 3} more` : '')

/**
 * "## Mechanical changes" (#76): the renames routing counted once, those that
 * cross a boundary, the hunks outside them and old names left at the head.
 * Undefined when run start found no rename.
 */
export function mechanicalSection(summary: MechanicalSummary | undefined): string | undefined {
  if (!summary?.groups.length) return undefined
  const lines = summary.groups.map((group) => group.boundary
    ? `- Rename ${renameName(group)} in ${group.hunks} places, reviewed as separate changes because it crosses a boundary: ${codeSpan(group.boundary.name)} ${group.boundary.reason}${group.boundary.at ? ` (${codeSpan(`${group.boundary.at.path}:${group.boundary.at.line}`)})` : ''}.`
    : `- Rename ${renameName(group)} in ${group.hunks} places across ${group.files.length} ${group.files.length === 1 ? 'file' : 'files'}.`)
  lines.push(summary.residual.length
    ? `- Not part of the rename: ${locations(summary.residual)}.`
    : '- Not part of the rename: nothing.')
  for (const { name, total, at, failed } of summary.leftovers) {
    lines.push(failed ? `- Old name ${codeSpan(name)}: the search at the head failed.`
      : total ? `- Old name ${codeSpan(name)} still at the head ${total} ${total === 1 ? 'time' : 'times'}: ${locations(at)}.`
      : `- Old name ${codeSpan(name)}: none left at the head.`)
  }
  return `## Mechanical changes\n${lines.join('\n')}`
}

function readMeta(ws: string): { mechanical?: MechanicalSummary; readingFiles?: ReadingFile[] } | undefined {
  try {
    return JSON.parse(readFileSync(join(ws, 'meta.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** A finding raised again over a settled point says which (#74, #71). */
function overridesNote({ thread, nonFinding }: SettledRef): string {
  return thread ? `Raised again over an earlier [review thread](${thread})` : `Overrides non-finding: ${plain(nonFinding ?? '')}`
}

/** An Also noted line for a point the report did not raise again. */
function settledNote({ what, thread, nonFinding }: SettledNote): string {
  return thread ? `- Already raised in review: ${plain(what)} · [review thread](${thread})`
    : `- Not a problem here, per non-findings entry “${plain(nonFinding ?? '')}”: ${plain(what)}`
}

export function renderRecord(record: ReviewRecord): string | undefined {
  if (record.review && completeSpec(record.review.specVersion)) return renderReview(record.review)
  return 'prose' in record
    ? render(record)
    : record.markdown
}

/** v0.7 is a complete, database-free source for the Markdown view. */
export function renderReview(review: Review): string {
  if (review.specVersion === '0.8' && isTestingReview(review)) return renderTestingReview(review)
  if (!completeSpec(review.specVersion) || !review.presentation || !review.summary || !review.changes || !review.readingGuide || !review.manualChecks || !review.title) {
    throw new Error('standalone rendering needs a complete v0.7 review; older exports need their saved report')
  }
  const { presentation, readingGuide } = review
  const details = Object.fromEntries(review.findings.map((finding) => [finding.findingId, {
    title: finding.title, what: finding.what, reason: finding.reason, fix: finding.fix, draft: finding.draft, overrides: finding.overrides,
  }]))
  return render({ review, title: review.title, ...presentation, readingGuide,
    prose: { ...presentation, details, manualChecks: review.manualChecks,
      summary: summaryMarkdown({ summary: review.summary, changes: review.changes, changesLabel: presentation.changesLabel, summaryNotes: presentation.summaryNotes }, review.subject, presentation.localHead !== undefined || review.subject.kind === 'uncommitted'),
      focusReasons: Object.fromEntries(readingGuide.filter((entry) => entry.why).map((entry) => [entry.path, entry.why!])),
    },
  })
}

function publish(ws: string, report: string, review: Review, checklist?: string): void {
  const files = [...(checklist === undefined ? [] : [['checklist.md', checklist]]), ['report.md', report], ['review.json', JSON.stringify(review, null, 2) + '\n']]
  const suffix = `.${randomUUID()}.tmp`
  try {
    for (const [file, contents] of files) writeFileSync(join(ws, file + suffix), contents, { flag: 'wx' })
    for (const [file] of files) renameSync(join(ws, file + suffix), join(ws, file))
  } finally {
    for (const [file] of files) rmSync(join(ws, file + suffix), { force: true })
  }
}

export function main({ positionals, values }: Args): void | Promise<void> {
  // The review's web page (review-page.ts), loaded only when asked for.
  if (values.html || values.open || values.out !== undefined) return import('./review-page').then(({ reviewPageMain }) => reviewPageMain({ positionals, values }))
  const host = values.host
  const validHost = host === 'claude' || host === 'codex'
  if (positionals.length !== 1 || [values.final, values.show, values['verification-input']].filter(Boolean).length > 1 ||
      (values['verification-input'] ? !validHost : host !== undefined)) {
    usageError('usage: reviewkit report <run> [--show|--final|--verification-input --host claude|codex]')
  }
  const [id] = positionals
  const { db, repo, run: opened } = openRun(id)
  try {
    if (values.show) {
      const record = opened.state === 'finished' ? reviewRecordOf(db, opened.key) : undefined
      const markdown = record && renderRecord(record)
      if (markdown === undefined) throw new Error(`no finished report stored for run ${id}`)
      process.stdout.write(markdown)
      return
    }
    console.log(renderReport(db, repo, id, { final: values.final === true, verificationInput: values['verification-input'] ? host as Host : undefined }))
  } catch (error) {
    console.error(`reviewkit report: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    db.close()
  }
}

/**
 * Render a run's draft (or, with `final`, its final review), or with
 * `verificationInput` return the verifier's batch as JSON instead. Returns
 * what `reviewkit report` prints; throws with every problem the render found.
 * `submit` renders the report stage with it too (#91).
 */
export function renderReport(db: Db, repo: number, id: string, { final = false, verificationInput }: { final?: boolean; verificationInput?: Host } = {}): string {
  const values = { final, 'verification-input': verificationInput !== undefined }
  const host = verificationInput
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run) throw new Error(`no run ${id} in this repository`)
    if (run.state !== 'active') throw new Error(`run ${id} is ${run.state}`)
    const ws = join(run.root, run.workspace)
    const intentFile = join(ws, 'intent.md')
    const subject = existsSync(intentFile) ? subjectFromIntent(readFileSync(intentFile, 'utf8')) : undefined
    const reportFile = join(ws, 'report.md')
    if (values.final && existsSync(reportFile) && !hasStructuredReview(db, run)) {
      if (fastApprovalInput(run)) throw new Error('an opt-in Lite verdict requires a structured report')
      const report = readFileSync(reportFile, 'utf8')
      const issues = markdownProblems(ws, report, { final: true, origin: subject?.origin, ...citationsOf(run) })
      if (issues.length) throw new Error(issues.join('\n'))
      saveReviewRecord(db, run.key, { markdown: report })
      return 'validated legacy report.md'
    }
    if (!subject || (isPrTarget(run.target) ? subject.number !== run.pr : subject.number !== undefined)) {
      throw new Error(`intent.md must identify the run’s ${isPrTarget(run.target) ? 'GitHub pull request' : 'GitHub repository'}`)
    }
    const { heading, origin, repository } = subject
    const title = titleOf(heading)
    const prose = readProse(ws)
    if (prose.trivial && fastApprovalInput(run)) throw new Error('an opt-in Lite verdict requires the regular Lite report')
    if (run.mode === 'headless' && values.final) {
      if (process.env.REVIEWKIT_HEADLESS_RUN === id || run.headlessLeaseUntil !== undefined ||
          !stagesOf(db, run.key).some((stage) => stage.stage === 'report' && stage.state === 'done')) {
        throw new Error('finishing a headless review requires a published Phase A draft')
      }
      requireHumanConfirmation(ws, prose)
    }
    if (isTestingRun(run)) {
      if (values['verification-input']) return JSON.stringify({ model: null, candidates: [] })
      return renderTestingReport(db, run, ws, { subject, title, prose, final: values.final === true })
    }
    const findings = findingsOf(db, run.key)
    const explainFile = join(ws, 'explain.md')
    const explain = existsSync(explainFile) ? readFileSync(explainFile, 'utf8') : undefined
    const removals = removedBehaviourVerdicts(explain ?? '')
    const gaps = removals.filter((r) => isGap(r.verdict))
    for (const finding of findings) {
      const links = prose.details?.[finding.findingId]?.removedBehaviour
      if (links === undefined) continue
      // explain.md may already be trimmed on a later render; the links were checked against it then.
      if (!Array.isArray(links) || !links.length || new Set(links).size !== links.length ||
          links.some((row) => !Number.isInteger(row) || row < 1 || (explain !== undefined && !isGap(removals[row - 1]?.verdict ?? '')))) {
        throw new Error(`report-prose.json: details.${finding.findingId}.removedBehaviour must list explain.md "Removed behaviour" rows (1-based) whose verdict is Fewer situations or Dropped, not explained`)
      }
    }
    for (const finding of findings) {
      const stages = prose.details?.[finding.findingId]?.sourceStages
      if (stages === undefined) continue
      if (!Array.isArray(stages) || !stages.length || new Set(stages).size !== stages.length ||
          stages.some((stage) => !(FINDING_STAGES as readonly unknown[]).includes(stage))) {
        throw new Error(`report-prose.json: details.${finding.findingId}.sourceStages must list distinct stages from ${FINDING_STAGES.join(', ')}`)
      }
    }
    for (const finding of findings) {
      const raisedAs = prose.details?.[finding.findingId]?.raisedAs
      if (raisedAs !== undefined && (raisedAs !== 'Blocker' || finding.category !== 'Should fix')) {
        throw new Error(`report-prose.json: details.${finding.findingId}.raisedAs may only be "Blocker", on a Should fix demoted for want of proof`)
      }
    }
    const settledIssues = settledProblems(prose, findings.map((f) => f.findingId), settledSources(ws, run.target, subject))
    if (settledIssues.length) throw new Error(settledIssues.join('\n'))
    const selectedHost = run.config?.host ?? host
    const hosts: Host[] = selectedHost ? [selectedHost] : ['claude', 'codex']
    const strongModels = hosts.flatMap((selectedHost) => ultraVerification(run, selectedHost)?.model ?? [])
    const allFindings = strongModels.length > 0
    // Findings this level leaves out on purpose aren't counted as unverified.
    const claims = allFindings ? findings : findings.filter((finding) =>
      isVerificationClaim(finding.category, prose.details?.[finding.findingId]?.evidenceKind) && inVerificationScope(run.level, prose.details?.[finding.findingId]))
    const candidates = claims.flatMap((finding) => verificationCandidate(run, finding, prose.details?.[finding.findingId], allFindings) ?? [])
    const verifyStage = prose.trivial ? undefined
      : run.level === 'lite' ? { run: false, reason: 'Lite' } : allFindings ? { run: true } : runVerifyStage(run)
    if (values['verification-input']) {
      if (!verifyStage?.run || (allFindings && selectedHost !== host)) return JSON.stringify({ model: null, candidates: [] })
      const batch = selectVerificationBatch(allFindings ? strongModels : runVerificationModels(run, host as Host), candidates)
      const citations = checkCitations(run.root, run.head, batch.candidates)
      const context = [COMMENTS_FILE, NON_FINDINGS_FILE].map((file) => join(ws, file)).filter((file) => existsSync(file))
      return JSON.stringify({
        model: batch.model,
        ...(allFindings ? { scope: 'all' } : {}),
        candidates: batch.candidates.map((candidate) => ({ ...candidate, code: citations.get(candidate.findingId) })),
        excluded: verificationExclusions(claims.length, candidates, batch.model),
        // What's already settled, for the verifier to weigh against each claim (#74, #71).
        ...(context.length ? { context } : {}),
      })
    }
    const recorded = prose.trivial ? undefined : readVerification(ws, candidates, allFindings ? strongModels : undefined)
    const decisions = recorded?.decisions
    const checked = decisions?.size ?? 0
    const refuted = [...(decisions?.values() ?? [])].filter((decision) => decision.outcome === 'disputed').length
    // An Ultra run can determine that no candidate has an independent stronger
    // model even when work did not need to dispatch a verifier.
    const noStrongBatch = allFindings && !prose.trivial && claims.length > 0 &&
      selectVerificationBatch(strongModels, candidates).model === null
    const verifierModel = recorded?.model === undefined && noStrongBatch ? null : recorded?.model
    const hasModelResult = verifierModel !== undefined
    const notRun = hasModelResult || !claims.length ? undefined
      : verifyStage && !verifyStage.run ? verifyStage.reason ?? 'off' : 'no verifier result was recorded'
    const excluded = hasModelResult || (notRun && verifyStage?.run) ? verificationExclusions(claims.length, candidates, verifierModel) : undefined
    const hasExclusions = excluded !== undefined && (excluded.unknownAttribution > 0 || (excluded.modelOverlap ?? 0) > 0)
    const citations = citationsOf(run)
    // Render findings as `path:line` while GitHub lacks the head, and keep doing so once a
    // render has: pushing between the draft and --final mustn't change the report's citations.
    const saved = reviewRecordOf(db, run.key)
    const local = citations.refuseLinks || (saved && 'prose' in saved && saved.localHead === run.head) ? { localHead: run.head } : {}
    const drift = scopeFinding(run.scope, repository, run.pr, origin)
    const exportedFindings: Review['findings'] = findings.map(({ evidence, ...f }) => {
      const details = prose.details?.[f.findingId]
      const kind = details?.evidenceKind ?? (f.category === 'Blocker' ? 'proof' : 'claim')
      const verification = decisions?.get(f.findingId)
      return {
        ...f, ...(verification ? { verification } : {}),
        ...(knownSourceModels(details?.sourceModels) ? { sourceModels: details.sourceModels } : {}),
        ...(details?.sourceStages !== undefined ? { sourceStages: details.sourceStages as FindingStage[] } : {}),
        // Kept in review.json so check-report can follow it after cleanup deletes report-prose.json.
        ...(details?.removedBehaviour !== undefined ? { removedBehaviour: details.removedBehaviour } : {}),
        evidence: kind === 'red-green' ? { kind, text: evidence, base: run.base, head: run.head } : { kind, text: evidence },
      }
    })
    if (drift) exportedFindings.unshift(drift)
    const unchecked = uncheckedOf(db, run.key)
    const fastApproval = fastApprovalForRun(run, prose, exportedFindings, unchecked.length > 0)
    const stages = stagesOf(db, run.key)
    const secondExplain = stages.find((row) => row.stage === 'second-explain' && row.state === 'done')
    if ((prose.explainerDisagreements !== undefined) !== Boolean(secondExplain)) {
      throw new Error('report-prose.json: supply explainerDisagreements (an empty array if the explanations agree) only when the second explainer completed')
    }
    const skippedStages = stages.filter((row) => row.state === 'skipped')
    const budgetRow = budgetRowOf(db, run.key)
    const budgetTokens = tokensOf(db, run)
    const review: Review = {
      specVersion: '0.6',
      reviewId: run.id,
      ...(run.incremental && run.previous ? { supersedes: run.previous } : {}),
      phase: values.final ? 'final' : 'draft',
      mode: values.final ? 'interactive' : run.mode,
      confirmedBy: run.mode === 'headless' && !values.final ? undefined : prose.confirmedBy,
      subject: {
        repository, kind: SUBJECT_KINDS[kindOf(run.target)], ...(isPrTarget(run.target) ? { pullRequest: run.pr } : {}), base: run.base, head: run.head,
        ...(origin === GITHUB_ORIGIN ? {} : { origin }),
      },
      verdict: { ...verdictOf(exportedFindings), ...(fastApproval ? { fastApproval } : {}), producedBy: { tool: 'reviewkit', version: versionInfo.version, models: prose.models } },
      findings: exportedFindings,
      verification: {
        checked, refuted, ...(hasModelResult ? { model: verifierModel } : {}), ...(notRun ? { notRun } : {}),
        ...(allFindings && !prose.trivial ? { scope: 'all' } : {}),
        ...(hasExclusions ? { excluded } : {}),
      },
      provenance: prose.provenance ?? {},
      ...(run.scope ? { scope: run.scope } : {}),
      ...(isStoredLevel(run.level) ? { level: run.level } : {}),
      coverage: {
        complete: !unchecked.some((item) => item.required),
        unchecked,
        skipped: skippedStages.map((row) => ({ stage: row.stage, reason: row.reason ?? '' })),
        ...(budgetTokens !== null ? { budget: { tokens: budgetTokens, used: budgetRow?.used ?? null, decision: budgetRow?.decision ?? null } } : {}),
      },
    }
    checkCitations(run.root, run.head, findings)
    const skipped = skippedStages
    const stageNotes = [
      local.localHead ? localHeadNote(SUBJECT_KINDS[kindOf(run.target)], run.head) : '',
      run.scope === null ? SCOPE_UNKNOWN : run.scope && !drift ? 'Scope: all changed paths are within the expected paths.' : '',
      mutationNote(run, ws),
      run.level === 'ultra' && run.config?.stages.higherLimits && stages.some((row) => row.stage === 'plan' && row.state === 'done') ? 'Ultra: higher investigation limits enabled' : '',
      run.level === 'ultra' && run.config?.stages.fullCallChains && stages.some((row) => row.stage === 'explain' && row.state === 'done') ? 'Ultra: full call-chain analysis' : '',
      run.level === 'ultra' && run.config?.stages.mediumRiskVariants && stages.some((row) => row.stage === 'audit' && row.state === 'done') ? 'Ultra: medium-risk condition variants considered' : '',
      secondExplain ? `Second explainer: ran on ${plain(secondExplain.model ?? 'unknown model')}` : '',
      stages.some(({ stage, state }) => stage === 'lenses' && state === 'done') ? `Ultra lenses: ${enabledLenses(run.level, run.config?.stages).join(', ')}` : '',
      removals.length ? `Removed behaviour: ${gaps.length} not fully replaced` : '',
      run.level === 'lite' ? LITE_NOTE
        : skipped.length ? `Skipped: ${skipped.map((s) => `${s.stage} (${plain(s.reason ?? '')})`).join(', ')}` : '',
      run.level === 'standard' && !prose.trivial ? STANDARD_NOTE : '',
      run.level === 'standard' && !prose.trivial ? deepSuggestion(deepReasons(review.verdict.counts.Blocker, gaps.length, {
        plan: readIfThere(join(ws, 'plan.md')), explain, audit: readIfThere(join(ws, 'audit.md')),
      })) ?? '' : '',
      inlineNote(stages),
      budgetNote(db, run),
      unchecked.some((item) => item.required) ? `Incomplete: required work was not done (${unchecked.filter((item) => item.required).map((item) => plain(item.what)).join('; ')})` : '',
      unchecked.length ? `Not checked: ${unchecked.map((item) => `${plain(item.what)} (${item.stage}, ${item.reason})`).join('; ')}` : '',
      allFindings && verifierModel === null ? 'Stronger verification: skipped (no finding had an independent stronger model)'
        : allFindings && verifierModel ? `Stronger verification: ${checked}/${claims.length} findings checked on ${plain(verifierModel)}, ${refuted} refuted`
        : hasModelResult ? `Independent verification: ${checked} checked, ${refuted} refuted`
        : notRun ? `${allFindings ? 'Stronger' : 'Independent'} verification: not run (${plain(notRun)})` : '',
      hasExclusions ? `Excluded from verification: ${[
        `${excluded.unknownAttribution} with unknown producer attribution`,
        ...(excluded.modelOverlap === undefined ? [] : [`${excluded.modelOverlap} with model overlap`]),
      ].join(', ')}` : '',
    ]
    const exclusions = exclusionNote(run.config?.exclude)
    const meta = readMeta(ws)
    const mechanical = mechanicalSection(meta?.mechanical)
    const files = meta?.readingFiles ?? (saved && 'prose' in saved && !meta ? saved.readingGuide : undefined) ?? (() => {
      try { return readingFiles(run.root, run.base, run.head, projectConfigOf(run), readIfThere(join(ws, 'project.md')) ?? '', run.config?.exclude?.files) }
      catch { return undefined } // Legacy runs can predate pinned commits or have already pruned them.
    })()
    const readingGuide = prose.trivial || !files ? undefined : !meta && saved && 'prose' in saved && saved.readingGuide
      ? saved.readingGuide : buildReadingGuide(files, {
        mechanical: meta?.mechanical, findings: exportedFindings,
        concerns: [
          ...(run.scope?.outsidePaths ?? []).map((path) => `Outside the stated scope: ${path}`),
          ...guideConcerns(explain ?? '', ['Not explained by the intent', 'Open questions', 'Needs Deep']),
          ...guideConcerns(readIfThere(join(ws, 'audit.md')) ?? '', ['Untested high-risk cases', 'Needs Deep']),
        ],
        unchecked: unchecked.map((item) => item.what),
        removedBehaviour: removals,
      })
    if (prose.focusReasons !== undefined) {
      const { reasons, dropped } = focusReasonsFor(prose.focusReasons, readingGuide ?? [])
      if (dropped.length) console.warn(`warning: dropped focusReasons for ${dropped.map((path) => JSON.stringify(path)).join(', ')}: no longer under Read closely`)
      prose.focusReasons = reasons
    }
    const record = { review, title, prose, stageNotes, scopeUnknown: run.scope === null, readingGuide, ...(exclusions ? { exclusions } : {}), ...(mechanical ? { mechanical } : {}), ...local }
    const { checks, checklist } = checklistFor(ws, prose, saved, `${subjectLabel(review.subject)}: ${title}`)
    validateRenderInputs(record)
    // Validate the authored view before normalizing it: normalization must not hide
    // unreachable links, placeholders or other invalid prose from the authoring input.
    const viewOptions = {
      final: values.final === true, origin, ...citations,
      gapLinks: gapLinks(exportedFindings), fastApproval: fastApproval ?? null,
      guide: readingGuide ? { entries: readingGuide, location: guideLocation(review.subject, Boolean(local.localHead) || review.subject.kind === 'uncommitted'), why: prose.focusReasons } : undefined,
      manualChecks: checks,
    }
    const authoredProblems = prose.trivial ? [] : markdownProblems(ws, render(record), viewOptions)
    if (authoredProblems.length) throw new Error(authoredProblems.join('\n'))
    Object.assign(review, completeReview(record))
    const problems = reviewProblems(review)
    if (problems.length) throw new Error(problems.join('\n'))
    const report = renderReview(review)
    const issues = prose.trivial ? [] : markdownProblems(ws, report, viewOptions)
    if (issues.length) throw new Error(issues.join('\n'))
    publish(ws, report, review, checklist)
    recordArtifacts(db, run, ['report.md', 'review.json', ...(checklist !== undefined ? ['checklist.md'] : [])])
    saveReviewRecord(db, run.key, record)
    return recorded?.stale
      ? `rendered report.md and review.json (ignored ${recorded.stale} saved verifier decision(s) that no longer match a finding)`
      : 'rendered report.md and review.json'
  })
}

/**
 * The run's manual checks with the reviewer's checklist results merged in, and
 * the checklist.md to publish (undefined without checks). Updates
 * `prose.manualChecks` with those results.
 */
function checklistFor(ws: string, prose: Prose, saved: ReviewRecord | undefined, label: string): { checks: ManualCheck[]; checklist?: string } {
  const previousChecklist = readIfThere(join(ws, 'checklist.md'))
  if (previousChecklist !== undefined && prose.manualChecks?.length) prose.manualChecks = checklistResults(prose.manualChecks, previousChecklist)
  const checks = prose.manualChecks ?? []
  if (checks.length && previousChecklist !== undefined && saved && 'prose' in saved &&
      JSON.stringify(saved.prose.manualChecks) === JSON.stringify(checks)) {
    const problems = checklistProblems(previousChecklist, checks)
    if (problems.length) throw new Error(problems.join('\n')) // Never erase reviewer results to repair an edited definition.
  }
  const fresh = () => checklistMarkdown(label, checks)
  const checklist = !checks.length ? undefined
    : previousChecklist === undefined ? fresh()
    : checklistProblems(previousChecklist, checks).length === 0 ? updateChecklistResults(previousChecklist, checks)
    // Definitions changed: keep recorded results and added sections, then let newer structured results win.
    : updateChecklistResults(carryChecklist(previousChecklist, fresh()), checks)
  if (checklist !== undefined) {
    const problems = checklistProblems(checklist, checks)
    if (problems.length) throw new Error(problems.join('\n'))
  }
  return { checks, checklist }
}

const TESTING_ONLY_FIELDS: (keyof Prose)[] = ['details', 'focusReasons', 'settled', 'explainerDisagreements', 'trivial', 'liteChecks']

/**
 * A testing run's report (#59): a v0.8 review with its cases and manual
 * checks, and no findings. Called inside renderReport's transaction.
 */
function renderTestingReport(db: Db, run: Run, ws: string, { subject, title, prose, final }: {
  subject: NonNullable<ReturnType<typeof subjectFromIntent>>; title: string; prose: Prose; final: boolean
}): string {
  const extra = TESTING_ONLY_FIELDS.filter((field) => prose[field] !== undefined)
  if (extra.length) throw new Error(`report-prose.json: a testing report has no ${extra.join(', ')}; write summary, cases and manualChecks`)
  if (findingsOf(db, run.key).length) throw new Error('a testing run records no findings; remove them')
  const summary = [...(prose.summary ?? '').matchAll(/^- (.+)$/gm)].map((match) => match[1].trim())
  if (!summary.length || (prose.summary ?? '').split(/\r?\n/).some((line) => line.trim() && !/^- /.test(line))) {
    throw new Error('report-prose.json: summary must be "- " bullets saying what the change should do, in plain words')
  }
  for (const [field, text] of [['summary', prose.summary], ['header', prose.header], ['notes', prose.notes]] as const) {
    for (const line of (text ?? '').split(/\r?\n/)) {
      const problem = line.trim() ? copiedTextProblem(line) : undefined
      if (problem) throw new Error(`report-prose.json: ${field} ${problem}`)
    }
  }
  if (!Array.isArray(prose.cases)) throw new Error('report-prose.json: cases must list the plan\'s cases with their probe results')
  for (const [i, item] of prose.cases.entries()) {
    for (const field of ['title', 'scenario', 'evidence'] as const) {
      const text = item?.[field]
      if (text === undefined && field === 'evidence') continue
      if (typeof text !== 'string' || !text.trim() || /[\r\n]/.test(text) || copiedTextProblem(text)) throw new Error(`report-prose.json: cases[${i}].${field} must be standalone, one-line text`)
    }
  }
  const { origin, repository } = subject
  const saved = reviewRecordOf(db, run.key)
  const citations = citationsOf(run)
  const local = citations.refuseLinks || (saved && 'prose' in saved && saved.localHead === run.head) ? { localHead: run.head } : {}
  const unchecked = uncheckedOf(db, run.key)
  const stages = stagesOf(db, run.key)
  const budgetRow = budgetRowOf(db, run.key)
  const budgetTokens = tokensOf(db, run)
  const review: Review = {
    specVersion: '0.8',
    purpose: 'testing',
    reviewId: run.id,
    phase: final ? 'final' : 'draft',
    mode: final ? 'interactive' : run.mode,
    confirmedBy: run.mode === 'headless' && !final ? undefined : prose.confirmedBy,
    subject: {
      repository, kind: SUBJECT_KINDS[kindOf(run.target)], ...(isPrTarget(run.target) ? { pullRequest: run.pr } : {}), base: run.base, head: run.head,
      ...(origin === GITHUB_ORIGIN ? {} : { origin }),
    },
    verdict: { ...verdictOf([]), producedBy: { tool: 'reviewkit', version: versionInfo.version, models: prose.models } },
    findings: [],
    verification: { checked: 0, refuted: 0 },
    provenance: prose.provenance ?? {},
    ...(isStoredLevel(run.level) ? { level: run.level } : {}),
    coverage: {
      complete: !unchecked.some((item) => item.required),
      unchecked,
      skipped: stages.filter((row) => row.state === 'skipped').map((row) => ({ stage: row.stage, reason: row.reason ?? '' })),
      ...(budgetTokens !== null ? { budget: { tokens: budgetTokens, used: budgetRow?.used ?? null, decision: budgetRow?.decision ?? null } } : {}),
    },
  }
  const stageNotes = [
    local.localHead ? `Tested at ${short(run.head)}, which was not on GitHub when this report was first rendered.` : '',
    inlineNote(stages),
    budgetNote(db, run),
    unchecked.some((item) => item.required) ? `Incomplete: required work was not done (${unchecked.filter((item) => item.required).map((item) => plain(item.what)).join('; ')})` : '',
    unchecked.length ? `Not checked: ${unchecked.map((item) => `${plain(item.what)} (${item.stage}, ${item.reason})`).join('; ')}` : '',
  ].filter(Boolean)
  const { checks, checklist } = checklistFor(ws, prose, saved, `${subjectLabel(review.subject)}: ${title}`)
  Object.assign(review, {
    title, summary, changes: [], readingGuide: [], manualChecks: checks,
    presentation: {
      stageNotes, scopeUnknown: false,
      ...(prose.header ? { header: prose.header } : {}), ...(prose.notes ? { notes: prose.notes } : {}), ...(prose.usage ? { usage: prose.usage } : {}),
      ...local,
    },
    testing: { cases: prose.cases },
  })
  const problems = reviewProblems(review)
  if (problems.length) throw new Error(problems.join('\n'))
  const report = renderReview(review)
  const issues = testingReportProblems(report, review)
  if (issues.length) throw new Error(issues.join('\n'))
  publish(ws, report, review, checklist)
  recordArtifacts(db, run, ['report.md', 'review.json', ...(checklist !== undefined ? ['checklist.md'] : [])])
  saveReviewRecord(db, run.key, { review, title, prose, stageNotes, scopeUnknown: false, ...local })
  return 'rendered report.md and review.json'
}
