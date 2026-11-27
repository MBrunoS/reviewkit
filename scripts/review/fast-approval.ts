import { filesOf, unionCoverage, type Coverage } from './lite-misses'
import { isPrTarget } from './target'
import type { Run } from './run-records'
import { runReportProfile } from './profiles'

/** Facts from pinned diffs at run start, retained when workspace context is trimmed. */
export interface FastApprovalInput {
  sourceLines: Coverage
  testLines: Coverage
  removedBehaviour: boolean
  riskySignal: boolean
  incomplete: boolean
  /** Intent caps or an unavailable linked closing issue left claims unseen. */
  claimsIncomplete?: boolean
}

export interface FastApprovalChecks {
  claims: 'checked' | 'unchecked'
  risk: 'clear' | 'found'
  removedBehaviour: 'clear' | 'found'
  testCoverage: { path: string; startLine: number; endLine: number; testPath: string; testLine: number }[]
}

export const FAST_APPROVAL_REASONS = [
  'blocker', 'should-fix', 'unchecked-claim', 'removed-behaviour', 'risky-signal', 'incomplete-review', 'uncovered-change',
] as const

type Reason = (typeof FAST_APPROVAL_REASONS)[number]

export interface FastApproval {
  outcome: 'ready' | 'closer-look'
  reasons: Reason[]
}

/** Unlike Lite miss coverage, a deletion gap is not an added source line or an added test assertion. */
export function addedLines(diff: string): Coverage {
  return filesOf(diff).flatMap(({ to, hunks }) => {
    const lines = hunks.flatMap(({ newStart, newCount }): [number, number][] =>
      newCount > 0 ? [[newStart, newStart + newCount - 1]] : [])
    return to && lines.length ? [{ path: to, lines }] : []
  })
}

/** The fast-approval input a run pinned: only at a level that may give the verdict, on a PR routed there automatically. */
export function fastApprovalInput(run: Pick<Run, 'level' | 'target' | 'config'>): FastApprovalInput | undefined {
  if (!runReportProfile(run).fastApproval || !isPrTarget(run.target) || run.config?.routing?.source !== 'automatic' ||
      run.config.routing.automatic !== run.level) return undefined
  return run.config.fastApproval
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const isLine = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export function fastApprovalChecks(value: unknown): FastApprovalChecks | undefined {
  if (!isRecord(value) || (value.claims !== 'checked' && value.claims !== 'unchecked') ||
      (value.risk !== 'clear' && value.risk !== 'found') ||
      (value.removedBehaviour !== 'clear' && value.removedBehaviour !== 'found') || !Array.isArray(value.testCoverage)) return undefined
  const testCoverage: FastApprovalChecks['testCoverage'] = []
  for (const location of value.testCoverage) {
    if (!isRecord(location)) return undefined
    const { path, startLine, endLine, testPath, testLine } = location
    if (typeof path !== 'string' || !isLine(startLine) || !isLine(endLine) || endLine < startLine ||
        typeof testPath !== 'string' || !isLine(testLine)) return undefined
    testCoverage.push({ path, startLine, endLine, testPath, testLine })
  }
  return { claims: value.claims, risk: value.risk, removedBehaviour: value.removedBehaviour, testCoverage }
}

function contains(coverage: Coverage, path: string, start: number, end: number): boolean {
  return coverage.some((file) => file.path === path && file.lines.some(([first, last]) => start >= first && end <= last))
}

function allChangesCovered(input: FastApprovalInput, checks: FastApprovalChecks | undefined): boolean {
  if (!checks || !input.sourceLines.length || !input.testLines.length) return false
  const cited: Coverage = []
  for (const { path, startLine, endLine, testPath, testLine } of checks.testCoverage) {
    if (!contains(input.sourceLines, path, startLine, endLine) || !contains(input.testLines, testPath, testLine, testLine)) return false
    cited.push({ path, lines: [[startLine, endLine]] })
  }
  const covered = unionCoverage([cited])
  return input.sourceLines.every(({ path, lines }) => lines.every(([start, end]) => contains(covered, path, start, end)))
}

export function fastApprovalOf(
  input: FastApprovalInput,
  rawChecks: unknown,
  findings: readonly { category: string; rule?: string; removedBehaviour?: number[] }[],
  unchecked: boolean,
): FastApproval {
  const checks = fastApprovalChecks(rawChecks)
  const reasons: Reason[] = []
  if (findings.some(({ category }) => category === 'Blocker')) reasons.push('blocker')
  if (findings.some(({ category }) => category === 'Should fix')) reasons.push('should-fix')
  if (input.claimsIncomplete || checks?.claims !== 'checked' || findings.some(({ rule }) => rule === 'claims')) reasons.push('unchecked-claim')
  if (input.removedBehaviour || checks?.removedBehaviour === 'found' || findings.some(({ removedBehaviour }) => removedBehaviour?.length)) reasons.push('removed-behaviour')
  if (input.riskySignal || checks?.risk === 'found') reasons.push('risky-signal')
  if (input.incomplete || unchecked || checks === undefined) reasons.push('incomplete-review')
  if (!allChangesCovered(input, checks)) reasons.push('uncovered-change')
  return { outcome: reasons.length ? 'closer-look' : 'ready', reasons }
}

const reasonText: Record<Reason, string> = {
  blocker: 'the review found a Blocker',
  'should-fix': 'the review found a Should fix',
  'unchecked-claim': 'a PR claim is unchecked or unsupported',
  'removed-behaviour': 'the diff signals removed behaviour',
  'risky-signal': 'the review flagged a risk signal',
  'incomplete-review': 'part of the review is incomplete',
  'uncovered-change': 'the review could not link all changed lines to changed tests',
}

export function fastApprovalForRun(
  run: Pick<Run, 'level' | 'target' | 'config'>,
  prose: { liteChecks?: unknown; header?: string } | undefined,
  findings: Parameters<typeof fastApprovalOf>[2],
  unchecked: boolean,
): FastApproval | undefined {
  const input = fastApprovalInput(run)
  if (input === undefined) return undefined
  // Older Lite instructions may still express a risk using the optional header.
  return fastApprovalOf({ ...input, riskySignal: input.riskySignal || Boolean(prose?.header) }, prose?.liteChecks, findings, unchecked)
}

export const FAST_APPROVAL_HEADING = /^\*\*(?:Looks ready for a quick approval|Needs a closer look)\*\* — /

export function fastApprovalLine(verdict: FastApproval): string {
  if (verdict.outcome === 'ready') {
    return '**Looks ready for a quick approval** — Lite checked the PR’s claims and linked the changed lines to changed tests, with no Blocker, Should fix, removed behaviour or risk signal.'
  }
  const reason = verdict.reasons[0]
  const suggestion = verdict.reasons.some((reason) => reason !== 'blocker' && reason !== 'should-fix')
    ? ' Rerun with `--standard` for a deeper review.' : ''
  return `**Needs a closer look** — ${reasonText[reason]}.${suggestion}`
}
