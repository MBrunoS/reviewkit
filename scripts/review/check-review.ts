import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import Ajv, { type ValidateFunction } from 'ajv'
import schema from '../../spec/review.schema.json'
import { usageError, type Args } from './args'
import { CATEGORIES, RISKS, findingsOf, type Finding, type FindingStage } from './findings'
import type { StoredLevel } from './depth'
import { parseRunId } from './runs'
import { kindOf, short, type TargetKind } from './target'
import { openRun } from './run-context'
import { fastApprovalMarkdownProblems, GITHUB_ORIGIN, isTrivialReport, reportProblems } from './check-report'
import { matchesPath, pathPattern, scopeFinding, type Scope } from './scope'
import type { Db } from './db'
import { artifactsOf, reviewRecordOf, sha256, type Run } from './run-records'
import { uncheckedOf } from './evidence'
import { FAST_APPROVAL_REASONS, fastApprovalForRun, fastApprovalInput, type FastApproval } from './fast-approval'
import { independent, isVerificationClaim, knownModel, knownSourceModels, modelName, type FindingVerification } from './verification'
import type { FindingText, ReviewContent } from './review-content'
import { renderReview } from './report'
import { manualCheckProblems } from './manual-checklist'
import { reviewReportProfile, runReportProfile, type RecordedPurpose } from './profiles'
import type { TestingCase } from './testing-report'

type Evidence =
  | { kind: 'claim' | 'proof'; text: string }
  | { kind: 'red-green'; text: string; base: string; head: string }

export type CodeFinding = Omit<Finding, 'evidence'> & FindingText & {
  evidence: Evidence
  sourceModels?: string[]
  /** The stages that raised the finding, when recorded. Absent for findings of older reviews: unattributed. */
  sourceStages?: FindingStage[]
  /** 1-based explain.md "Removed behaviour" rows this finding covers. */
  removedBehaviour?: number[]
  /** A stack review only: the PR of the stack whose change the finding is on. Absent when no PR of the stack changed that code. */
  pullRequest?: number
  verification?: Omit<FindingVerification, 'reason'> & { reason?: string }
}
type ScopeFinding = NonNullable<ReturnType<typeof scopeFinding>> & FindingText

export interface Review extends Partial<ReviewContent> {
  specVersion: '0.1' | '0.2' | '0.3' | '0.4' | '0.5' | '0.6' | '0.7' | '0.8' | '0.9'
  /** v0.8: what the review is for: `codeReview`, or the name of the purpose that isn't one (profiles.ts), such as `testing` (#59). spec/review.schema.json lists them. */
  purpose?: 'codeReview' | RecordedPurpose
  /** v0.8 testing reviews: the plan's cases and what probing them showed. */
  testing?: { cases: TestingCase[] }
  reviewId: string
  supersedes?: string
  phase: 'draft' | 'final'
  mode: 'interactive' | 'headless'
  confirmedBy?: string
  /** v0.6 adds `kind`; `pullRequest` is present exactly when the subject is a pull request. */
  subject: { repository: string; origin?: string; kind?: SubjectKind; pullRequest?: number; base: string; head: string }
  verdict: ReturnType<typeof verdictOf> & {
    fastApproval?: FastApproval
    producedBy: { tool: string; version: string; models?: Record<string, string> }
  }
  findings: (CodeFinding | ScopeFinding)[]
  provenance: { authorClass?: string; agent?: string; session?: string }
  verification?: {
    checked: number
    refuted: number
    /** Ultra optionally verifies every code finding. The default scope is claims. */
    scope?: 'all'
    /** The selected verifier, or null when no configured model was independent. Absent when verification didn't run. */
    model?: string | null
    notRun?: string
    excluded?: { unknownAttribution: number; modelOverlap?: number }
  }
  scope?: Scope
  /** v0.5: the level the run used. */
  level?: StoredLevel
  /** v0.4: what the review did not check, and whether its required work completed. */
  coverage?: Coverage
}

export interface Coverage {
  complete: boolean
  unchecked: { stage: string; what: string; reason: 'limit' | 'budget' | 'blocked' | 'headless'; required: boolean }[]
  /** v0.5: stages the run did not run, and why. */
  skipped?: { stage: string; reason: string }[]
  budget?: { tokens: number; used: number | null; decision: 'continue' | 'finish' | null }
}

/** What a review looked at (v0.6). Earlier versions review pull requests only. */
export type SubjectKind = 'pullRequest' | 'commit' | 'range' | 'stack' | 'uncommitted'
export const SUBJECT_KINDS: Record<TargetKind, SubjectKind> = { pr: 'pullRequest', commit: 'commit', range: 'range', stack: 'stack', uncommitted: 'uncommitted' }

/** How a report's heading names its subject: "PR #42", "commit 0123456789ab", … */
export function subjectLabel({ kind, pullRequest, base, head }: Review['subject']): string {
  switch (kind ?? 'pullRequest') {
    case 'pullRequest': return `PR #${pullRequest}`
    case 'commit': return `commit ${short(head)}`
    case 'range': return `range ${short(base)}..${short(head)}`
    case 'stack': return `stack ${short(base)}..${short(head)}`
    case 'uncommitted': return `uncommitted changes on ${short(base)}`
  }
}

/** v0.3 and later exclude disputed findings from the verdict and carry verification. */
const currentSpec = (version: Review['specVersion']) => ['0.3', '0.4', '0.5', '0.6', '0.7', '0.8', '0.9'].includes(version)
/** v0.7 and later carry complete content: the delivery source. */
export const completeSpec = (version: Review['specVersion']) => version === '0.7' || version === '0.8' || version === '0.9'

export function verdictOf(
  findings: (Pick<Finding, 'category' | 'risk'> & Pick<CodeFinding, 'verification'>)[],
  includeDisputed = false,
) {
  const active = includeDisputed ? findings : findings.filter((finding) => finding.verification?.outcome !== 'disputed')
  const counts = { Blocker: 0, 'Should fix': 0, 'Test improvement': 0, 'Follow-up': 0 }
  for (const finding of active) counts[finding.category]++
  return {
    counts,
    blocking: counts.Blocker > 0,
    risk: RISKS.find((risk) => active.some((finding) => finding.risk === risk)) ?? 'L',
  }
}

let validate: ValidateFunction<Review> | undefined

export function reviewProblems(input: unknown): string[] {
  validate ??= new Ajv({ allErrors: true }).compile<Review>(schema)
  if (!validate(input)) return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`)
  const { findings, subject, verdict } = input
  const expected = verdictOf(findings, !currentSpec(input.specVersion))
  const profile = reviewReportProfile(input)
  const problems: string[] = profile.view.reviewProblems(input)
  if (verdict.blocking !== expected.blocking || verdict.risk !== expected.risk ||
      CATEGORIES.some((category) => verdict.counts[category] !== expected.counts[category])) {
    problems.push('verdict does not agree with findings')
  }
  if (verdict.fastApproval) {
    const { outcome, reasons } = verdict.fastApproval
    const ordered = FAST_APPROVAL_REASONS.filter((reason) => reasons.includes(reason))
    if (!['0.6', '0.7', '0.8', '0.9'].includes(input.specVersion) || !profile.fastApproval || subject.kind !== 'pullRequest') {
      problems.push('verdict.fastApproval requires a Lite pull request review')
    }
    if (!isDeepStrictEqual(ordered, reasons) ||
        (outcome === 'ready') !== (reasons.length === 0) ||
        reasons.includes('blocker') !== findings.some(({ category }) => category === 'Blocker') ||
        reasons.includes('should-fix') !== findings.some(({ category }) => category === 'Should fix') ||
        (outcome === 'ready' && (input.coverage?.unchecked.length || input.coverage?.complete === false))) {
      problems.push('verdict.fastApproval does not agree with findings or coverage')
    }
  }
  if (new Set(findings.map((f) => f.findingId)).size !== findings.length) problems.push('finding ids must be unique')
  if (input.coverage) {
    if (!['0.4', '0.5', '0.6', '0.7', '0.8', '0.9'].includes(input.specVersion)) problems.push('coverage requires specVersion 0.4 or later')
    if (input.coverage.complete !== !input.coverage.unchecked.some((item) => item.required)) {
      problems.push('coverage.complete must be false exactly when required work went unchecked')
    }
  }
  if (currentSpec(input.specVersion) && input.verification) {
    const { model, notRun, excluded } = input.verification
    const allFindings = input.verification.scope === 'all'
    if (allFindings) problems.push('verification scope all is no longer supported')
    const checked = findings.filter((f) => 'path' in f && f.verification)
    const refuted = checked.filter((f) => 'path' in f && f.verification?.outcome === 'disputed')
    if (input.verification.checked !== checked.length || input.verification.refuted !== refuted.length) {
      problems.push('verification counts do not agree with findings')
    }
    if ((model === undefined) === (notRun === undefined) && (model !== undefined || checked.length > 0)) {
      problems.push('verification needs either the verifier model or the reason it did not run')
    }
    if (model === undefined || model === null ? checked.length > 0
      : checked.some((f) => 'path' in f && modelName(f.verification!.model) !== modelName(model))) {
      problems.push('finding verifications must come from the recorded verifier model')
    }
    if (excluded) {
      const claims = findings.filter((f): f is CodeFinding => 'path' in f && (allFindings || isVerificationClaim(f.category, f.evidence.kind)))
      const known = claims.filter((f) => knownSourceModels(f.sourceModels)) as (CodeFinding & { sourceModels: string[] })[]
      const overlap = model === undefined ? undefined
        : model === null ? known.length : known.filter((f) => !independent(model, f)).length
      // A Standard review verifies only Blockers demoted for want of proof, which review.json doesn't mark,
      // so its exclusions may count fewer claims than the findings hold, never more.
      const scoped = profile.verificationScope === 'demoted-blockers'
      const agrees = (count: number | undefined, all: number | undefined) =>
        scoped ? (count === undefined) === (all === undefined) && (count ?? 0) <= (all ?? 0) : count === all
      if (!agrees(excluded.unknownAttribution, claims.length - known.length) || !agrees(excluded.modelOverlap, overlap)) {
        problems.push('verification exclusions do not agree with findings')
      }
    }
  }
  if (input.confirmedBy && (input.phase !== 'final' || input.mode !== 'interactive')) {
    problems.push('confirmedBy requires a final interactive review')
  }
  if (input.scope && input.specVersion !== '0.1') {
    const { expectedPaths, outsidePaths } = input.scope
    if (!expectedPaths.length || !expectedPaths.every(pathPattern) ||
        outsidePaths.some((path) => expectedPaths.some((pattern) => matchesPath(path, pattern)))) {
      problems.push('scope must contain valid expected paths and changed paths outside them')
    }
    if (findings.filter((f) => !('path' in f)).length !== Number(outsidePaths.length > 0)) {
      problems.push('scope finding does not agree with scope')
    }
  }
  for (const f of findings) {
    if (completeSpec(input.specVersion) && ['Blocker', 'Should fix'].includes(f.category)) {
      for (const key of ['title', 'what', 'reason', 'fix'] as const) if (!f[key]?.trim()) problems.push(`${f.findingId}: ${key} must contain meaningful text`)
    }
    if (!('path' in f)) continue
    if (f.category === 'Blocker' && f.evidence.kind === 'claim') problems.push(`${f.findingId}: a Blocker needs proof`)
    const verification = f.verification
    if (currentSpec(input.specVersion) && verification) {
      if (f.category !== 'Should fix') problems.push(`${f.findingId}: only Should fix findings can have verification`)
      if (f.evidence.kind !== 'claim') problems.push(`${f.findingId}: only claim evidence can have verification`)
      if (!knownSourceModels(f.sourceModels)) problems.push(`${f.findingId}: verification requires known source models`)
      else if (f.sourceModels.some((source) => modelName(source) === modelName(verification.model))) {
        problems.push(`${f.findingId}: the verifier model must differ from the source models`)
      }
      if (!knownModel(verification.model)) problems.push(`${f.findingId}: verification requires a known verifier model`)
    }
    if (f.startLine > f.endLine) problems.push(`${f.findingId}: line range is reversed`)
    if (f.evidence.kind === 'red-green' && (f.evidence.base !== subject.base || f.evidence.head !== subject.head)) {
      problems.push(`${f.findingId}: red-green evidence must pin the review base and head`)
    }
  }
  return problems
}

/** The cross-field rules a code review's review.json meets beyond its schema: those of a complete (v0.7 or later) one. */
export function codeReviewProblems(input: Review): string[] {
  if (!completeSpec(input.specVersion)) return []
  const { findings, subject, verdict } = input
  const problems: string[] = []
  const guide = input.readingGuide!
  if (new Set(guide.map((entry) => entry.path)).size !== guide.length) problems.push('readingGuide paths must be unique')
  for (const entry of guide) {
    if (entry.group === 'Safe to skip' && !entry.evidence.length) problems.push(`${entry.path}: Safe to skip requires evidence`)
    if (findings.some((finding) => 'path' in finding && finding.path === entry.path) && entry.group !== 'Read closely') problems.push(`${entry.path}: findings require Read closely`)
  }
  for (const change of input.changes!) for (const point of change.locations) {
    if (point.startLine > point.endLine) problems.push('change location line range is reversed')
  }
  problems.push(...manualCheckProblems(input.manualChecks))
  if (new Set(input.manualChecks!.map((check) => check.id)).size !== input.manualChecks!.length) problems.push('manual check ids must be unique')
  if (!input.presentation!.trivial && (!input.summary!.length || !input.changes!.length)) problems.push('regular v0.7 reviews need summary bullets and changes')
  if (input.presentation!.localHead !== undefined && input.presentation!.localHead !== subject.head) problems.push('presentation.localHead must match subject.head')
  if (input.presentation!.trivial && findings.length) problems.push('a trivial review cannot have findings')
  if (input.presentation!.trivial && !isTrivialReport(input.presentation!.trivial!)) problems.push('presentation.trivial must be a single Trivial line')
  if (input.phase === 'final' && /^\*\*Hand-off:\*\* pending/m.test(input.presentation!.header ?? '')) problems.push('a final review cannot have a pending hand-off')
  if (!input.presentation!.trivial && !problems.length) problems.push(...reportProblems(renderReview(input), () => true, {
    origin: subject.origin, fastApproval: verdict.fastApproval, manualChecks: input.manualChecks,
    ...(input.presentation!.localHead || subject.kind === 'uncommitted' ? { localHead: subject.head, refuseLinks: true } : {}),
  }))
  return problems
}

/** Where review.json departs from its run. */
function runReviewProblems(db: Db, run: Run, review: Review, final = false): string[] {
  const problems: string[] = []
  const kind = review.subject.kind ?? 'pullRequest'
  if (review.reviewId !== run.id || kind !== SUBJECT_KINDS[kindOf(run.target)] ||
      (kind === 'pullRequest' && review.subject.pullRequest !== run.pr) ||
      review.subject.head !== run.head || review.subject.base !== run.base) {
    problems.push('review.json belongs to a different run')
  }
  if (final && review.phase !== 'final') problems.push('render the final review with reviewkit report --final')
  if (review.level !== undefined && review.level !== run.level) problems.push(`review.json level ${review.level} differs from the run's level ${run.level}`)
  if (run.mode === 'headless') {
    if (review.phase === 'draft' && review.mode !== 'headless') problems.push('a headless draft must declare mode: headless')
    // Finished without a person (#158), a headless run's final review stays mode: headless; one a person confirmed names them.
    if (review.phase === 'final' && review.mode === 'interactive' && !review.confirmedBy?.trim()) {
      problems.push('a final review of a headless run marked interactive requires confirmedBy')
    }
  }
  const ws = join(run.root, run.workspace)
  const artifacts = new Map(artifactsOf(db, run.key).map(({ path, sha256 }) => [path, sha256]))
  for (const file of ['report.md', 'review.json']) {
    try {
      if (artifacts.get(file) === sha256(join(ws, file))) continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    problems.push(`${file} differs from the rendered review`)
  }
  // A testing review measures no scope: it looks for no code findings, the scope one included.
  const { view } = reviewReportProfile(review)
  if (view !== runReportProfile(run).view) problems.push('review.json purpose differs from the recorded run')
  if (view.measuresScope && run.scope !== undefined && !isDeepStrictEqual(run.scope ?? undefined, review.scope)) {
    problems.push('review.json scope differs from the recorded run')
  }
  const drift = !view.measuresScope ? undefined : scopeFinding(run.scope, review.subject.repository, run.pr, review.subject.origin ?? GITHUB_ORIGIN)
  if (!isDeepStrictEqual(review.findings.filter((f) => !('path' in f)).map(({ findingId, category, risk, rule, evidence }) => ({ findingId, category, risk, rule, evidence })), drift ? [drift] : [])) {
    problems.push('scope finding differs from the recorded run')
  }
  if (fastApprovalInput(run) || review.verdict.fastApproval) {
    const record = reviewRecordOf(db, run.key)
    const prose = record && 'prose' in record ? record.prose : undefined
    const expectedApproval = fastApprovalForRun(run, prose, review.findings, uncheckedOf(db, run.key).length > 0)
    if (!isDeepStrictEqual(expectedApproval, review.verdict.fastApproval)) {
      problems.push('verdict.fastApproval differs from the recorded Lite checks, findings or signals')
    }
    const path = join(ws, 'report.md')
    if (existsSync(path)) problems.push(...fastApprovalMarkdownProblems(readFileSync(path, 'utf8'), expectedApproval))
  }
  const savedFindings = review.findings.filter((f) => 'path' in f)
  if (completeSpec(review.specVersion) && existsSync(join(ws, 'report.md')) && readFileSync(join(ws, 'report.md'), 'utf8') !== renderReview(review)) {
    problems.push('report.md is not the rendered view of review.json')
  }
  const current = findingsOf(db, run.key)
  if (current.length !== savedFindings.length || current.some((row, i) => {
    const saved = savedFindings[i]
    return Object.entries(row).some(([key, value]) => (key === 'evidence' ? saved.evidence.text : saved[key as keyof typeof saved]) !== value)
  })) problems.push('findings changed after rendering; render the review again')
  return problems
}

export function hasStructuredReview(db: Db, run: Run): boolean {
  const ws = join(run.root, run.workspace)
  return ['report-prose.json', 'review.json'].some((file) => existsSync(join(ws, file))) ||
    artifactsOf(db, run.key).some(({ path }) => path === 'review.json' || path === 'report-prose.json')
}

export function checkRunReview(db: Db, run: Run, final = false): string[] {
  const review = JSON.parse(readFileSync(join(run.root, run.workspace, 'review.json'), 'utf8'))
  const problems = reviewProblems(review)
  return problems.length ? problems : runReviewProblems(db, run, review, final)
}

export function validateReviewArtifacts(db: Db, run: Run) {
  const workspace = join(run.root, run.workspace)
  const report = join(workspace, 'report.md')
  const review = join(workspace, 'review.json')
  if (![report, review].every((file) => lstatSync(file).isFile())) throw new Error('report artifacts must be regular files')
  const exported: Review = JSON.parse(readFileSync(review, 'utf8'))
  const problems = reviewProblems(exported)
  if (!problems.length) problems.push(...runReviewProblems(db, run, exported))
  if (problems.length) throw new Error(problems.join('\n'))
  // Older exports have no coverage: completeness unknown, never assumed.
  return { report, review, phase: exported.phase, mode: exported.mode, complete: exported.coverage?.complete ?? null }
}

export function main({ positionals }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit check review <run|file>')
  const [target] = positionals
  const opened = parseRunId(target) ? openRun(target) : undefined
  try {
    const problems = opened ? checkRunReview(opened.db, opened.run) : reviewProblems(JSON.parse(readFileSync(target, 'utf8')))
    if (problems.length) throw new Error(problems.join('\n'))
    console.log('review.json ok')
  } catch (error) {
    console.error(`reviewkit check review: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    opened?.db.close()
  }
}
