import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import Ajv, { type ValidateFunction } from 'ajv'
import schema from '../../spec/review.schema.json'
import { usageError, type Args } from './args'
import { CATEGORIES, RISKS, findingsOf, type Finding } from './findings'
import { parseRunId } from './runs'
import { openRun } from './run-context'
import { artifactsOf, sha256, type Db, type Run } from './state'

type Evidence =
  | { kind: 'claim' | 'proof'; text: string }
  | { kind: 'red-green'; text: string; base: string; head: string }

export interface Review {
  specVersion: '0.1'
  reviewId: string
  supersedes?: string
  phase: 'draft' | 'final'
  mode: 'interactive' | 'headless'
  confirmedBy?: string
  subject: { repository: string; origin?: string; pullRequest: number; base: string; head: string }
  verdict: ReturnType<typeof verdictOf> & {
    producedBy: { tool: string; version: string; models?: Record<string, string> }
  }
  findings: (Omit<Finding, 'evidence'> & { evidence: Evidence })[]
  provenance: { authorClass?: string; agent?: string; session?: string }
}

export function verdictOf(findings: Pick<Finding, 'category' | 'risk'>[]) {
  const counts = { Blocker: 0, 'Should fix': 0, 'Test improvement': 0, 'Follow-up': 0 }
  for (const finding of findings) counts[finding.category]++
  return {
    counts,
    blocking: counts.Blocker > 0,
    risk: RISKS.find((risk) => findings.some((finding) => finding.risk === risk)) ?? 'L',
  }
}

let validate: ValidateFunction<Review> | undefined

export function reviewProblems(input: unknown): string[] {
  validate ??= new Ajv({ allErrors: true }).compile<Review>(schema)
  if (!validate(input)) return (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`)
  const { findings, subject, verdict } = input
  const expected = verdictOf(findings)
  const problems: string[] = []
  if (verdict.blocking !== expected.blocking || verdict.risk !== expected.risk ||
      CATEGORIES.some((category) => verdict.counts[category] !== expected.counts[category])) {
    problems.push('verdict does not agree with findings')
  }
  if (new Set(findings.map((f) => f.findingId)).size !== findings.length) problems.push('finding ids must be unique')
  if (input.confirmedBy && (input.phase !== 'final' || input.mode !== 'interactive')) {
    problems.push('confirmedBy requires a final interactive review')
  }
  for (const f of findings) {
    if (f.category === 'Blocker' && f.evidence.kind === 'claim') problems.push(`${f.findingId}: a Blocker needs proof`)
    if (f.startLine > f.endLine) problems.push(`${f.findingId}: line range is reversed`)
    if (f.evidence.kind === 'red-green' && (f.evidence.base !== subject.base || f.evidence.head !== subject.head)) {
      problems.push(`${f.findingId}: red-green evidence must pin the review base and head`)
    }
  }
  return problems
}

function runReviewProblems(db: Db, run: Run, review: Review, final = false): string[] {
  const problems: string[] = []
  if (review.reviewId !== run.id || review.subject.pullRequest !== run.pr ||
      review.subject.head !== run.head || review.subject.base !== run.base) {
    problems.push('review.json belongs to a different run')
  }
  if (final && review.phase !== 'final') problems.push('render the final review with reviewkit report --final')
  const ws = join(run.root, run.workspace)
  const artifacts = new Map(artifactsOf(db, run.id).map(({ path, sha256 }) => [path, sha256]))
  for (const file of ['report.md', 'review.json']) {
    try {
      if (artifacts.get(file) === sha256(join(ws, file))) continue
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    problems.push(`${file} differs from the rendered review`)
  }
  const current = findingsOf(db, run.id)
  if (current.length !== review.findings.length || current.some((row, i) => {
    const saved = review.findings[i]
    return Object.entries(row).some(([key, value]) => (key === 'evidence' ? saved.evidence.text : saved[key as keyof typeof saved]) !== value)
  })) problems.push('findings changed after rendering; render the review again')
  return problems
}

export function hasStructuredReview(db: Db, run: Run): boolean {
  const ws = join(run.root, run.workspace)
  return ['report-prose.json', 'review.json'].some((file) => existsSync(join(ws, file))) ||
    artifactsOf(db, run.id).some(({ path }) => path === 'review.json' || path === 'report-prose.json')
}

export function checkRunReview(db: Db, run: Run, final = false): string[] {
  const review = JSON.parse(readFileSync(join(run.root, run.workspace, 'review.json'), 'utf8'))
  const problems = reviewProblems(review)
  return problems.length ? problems : runReviewProblems(db, run, review, final)
}

export function main({ positionals }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit check-review <run|file>')
  const [target] = positionals
  const opened = parseRunId(target) ? openRun(target) : undefined
  try {
    const problems = opened ? checkRunReview(opened.db, opened.run) : reviewProblems(JSON.parse(readFileSync(target, 'utf8')))
    if (problems.length) throw new Error(problems.join('\n'))
    console.log('review.json ok')
  } catch (error) {
    console.error(`reviewkit check-review: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    opened?.db.close()
  }
}
