/**
 * The testing run's report (#59): the plan's cases with what probing them on
 * the running app showed, and the checks left for a person. Pure: a complete
 * v0.8 testing review in, Markdown or closeout lines out. It never prints a
 * code-review verdict: a testing review looks for no findings, so "nothing
 * blocks" would be a claim it can't make (NOT_A_CODE_REVIEW says so instead).
 */
import type { Review } from './check-review'
import { subjectLabel } from './check-review'
import { manualCheckProblems, pendingChecks, type ManualCheck } from './manual-checklist'
import { NOT_A_CODE_REVIEW, TESTING_NAME } from './testing'

export const PROBE_RESULTS = ['confirmed', 'defect', 'inconclusive', 'notProbed'] as const
export type ProbeResult = (typeof PROBE_RESULTS)[number]

/** One plan case as the testing review carries it. */
export interface TestingCase {
  id: string
  title: string
  risk: 'H' | 'M' | 'L'
  /** Given/When/Then, in words. */
  scenario: string
  probe: ProbeResult
  /** What the probe showed: required unless the case was not probed. */
  evidence?: string
  /** The manual check (M-number) that covers the case, when a person checks it. */
  manualCheck?: string
}

/** The report-prose.json fields a testing run's report stage writes. */
export const TESTING_PROSE_FIELDS = ['summary', 'cases', 'manualChecks', 'header', 'notes', 'usage'] as const

type Outcome = 'failed' | 'worked' | 'unclear' | 'person' | 'untested'
const OUTCOME_WORDS: Record<Outcome, string> = { failed: 'Failed', worked: 'Worked', unclear: "Couldn't tell", person: 'Left for a person', untested: 'Not tested' }
const RISKS = ['H', 'M', 'L']

const plain = (value: string) => value.replace(/\s+/g, ' ').trim().replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!).replace(/[\\`*_\[\]|]/g, '\\$&')
const singleLine = (value: string) => value.replace(/[\r\n\t]+/g, ' ').trim()

export const isTestingReview = (review: Pick<Review, 'purpose'>): boolean => review.purpose === 'testing'

/** A case's outcome: its probe, or the result of the manual check that covers it. */
function outcomeOf(item: TestingCase, checks: ManualCheck[]): Outcome {
  if (item.probe === 'defect') return 'failed'
  if (item.probe === 'confirmed') return 'worked'
  if (item.probe === 'inconclusive') return 'unclear'
  const check = item.manualCheck ? checks.find((c) => c.id === item.manualCheck) : undefined
  if (!check) return 'untested'
  return check.result?.status === 'fail' ? 'failed' : check.result?.status === 'pass' ? 'worked' : 'person'
}

/** A case's outcome in words ("Failed", "Worked", "Couldn't tell", …), as the report's Result column starts. */
export const caseOutcome = (item: TestingCase, checks: ManualCheck[]): string => OUTCOME_WORDS[outcomeOf(item, checks)]

const cases = (review: Review) => review.testing?.cases ?? []
const checks = (review: Review) => review.manualChecks ?? []
const byRisk = <T extends { risk: string }>(items: T[]) => [...items].sort((a, b) => RISKS.indexOf(a.risk) - RISKS.indexOf(b.risk))

/** "6 cases · 1 failed · 2 worked · 1 couldn't tell · 1 left for a person · 1 not tested". */
export function testingOutcome(review: Review): string {
  const all = cases(review)
  const count = (outcome: Outcome) => all.filter((item) => outcomeOf(item, checks(review)) === outcome).length
  return `${all.length} ${all.length === 1 ? 'case' : 'cases'} · ${count('failed')} failed · ${count('worked')} worked · ${count('unclear')} couldn't tell · ${count('person')} left for a person · ${count('untested')} not tested`
}

/** "Manual checks: 3 (1 failed, 1 passed, 1 pending)", or undefined without checks. */
function checksLine(review: Review): string | undefined {
  const all = checks(review)
  if (!all.length) return undefined
  const status = (s: string) => all.filter((check) => check.result?.status === s).length
  return `Manual checks: ${all.length} (${status('fail')} failed, ${status('pass')} passed, ${pendingChecks(all).length} pending or skipped)`
}

export function testingHeading(review: Review): string {
  return `# ${TESTING_NAME}: ${subjectLabel(review.subject)}, ${plain(review.title ?? '')}`
}

/** The QA report: the only Markdown view of a testing review. */
export function renderTestingReview(review: Review): string {
  const all = byRisk(cases(review))
  const manual = checks(review)
  const presentation = review.presentation!
  const failed = all.filter((item) => outcomeOf(item, manual) === 'failed')
  const failedChecks = byRisk(manual.filter((check) => check.result?.status === 'fail' && !all.some((item) => item.manualCheck === check.id)))
  const how = (item: TestingCase) => item.probe !== 'notProbed' ? 'Probe on the local app' : item.manualCheck ? `By hand (${item.manualCheck})` : 'Not tested'
  const result = (item: TestingCase) => {
    const check = item.manualCheck ? manual.find((c) => c.id === item.manualCheck) : undefined
    const detail = item.evidence ?? (check?.result?.notes || '')
    return `${OUTCOME_WORDS[outcomeOf(item, manual)]}${detail.trim() ? `: ${plain(detail)}` : ''}`
  }
  const pending = pendingChecks(manual)
  const sections = [
    `${testingHeading(review)}\n**${testingOutcome(review)}**`,
    checksLine(review),
    NOT_A_CODE_REVIEW,
    presentation.header,
    failed.length || failedChecks.length ? `## Failed\n${[
      ...failed.map((item) => `- **[${item.risk}] ${plain(item.title)}**\n  **Scenario:** ${plain(item.scenario)}\n  **What happened:** ${result(item).replace(/^Failed: /, '')}`),
      ...failedChecks.map((check) => `- **[${check.risk}] ${check.id}: ${plain(check.title)}** (checked by hand)\n  **Expected:** ${plain(check.expected)}\n  **What happened:** ${plain(check.result?.notes || 'failed')}`),
    ].join('\n')}` : undefined,
    `## What it should do\n${(review.summary ?? []).map((line) => `- ${line}`).join('\n')}`,
    `## Cases\n| Risk | Case | How | Result |\n| --- | --- | --- | --- |\n${all.map((item) =>
      `| ${item.risk} | **${plain(item.title)}**: ${plain(item.scenario)} | ${how(item)} | ${result(item)} |`).join('\n')}`,
    manual.length ? `## Check by hand\n[Manual testing checklist](checklist.md): ${manual.length} ${manual.length === 1 ? 'check' : 'checks'}, ${pending.length} pending or skipped.` : undefined,
    presentation.stageNotes.filter(Boolean).length ? `## Coverage\n${presentation.stageNotes.filter(Boolean).join('\n\n')}` : undefined,
    presentation.notes,
    presentation.usage,
  ]
  return sections.filter(Boolean).join('\n\n') + '\n'
}

/** What `closeout` prints for a testing review. */
export function testingCloseout(review: Review, reportPath: string | undefined, command: string): string {
  const all = byRisk(cases(review))
  const manual = checks(review)
  const named = (label: string, risk: string, title: string) => `- ${label} [${risk}]: ${singleLine(title)}`
  return [
    `${TESTING_NAME} of ${subjectLabel(review.subject)}: ${testingOutcome(review)}`,
    ...all.filter((item) => ['failed', 'unclear'].includes(outcomeOf(item, manual)))
      .map((item) => named(OUTCOME_WORDS[outcomeOf(item, manual)], item.risk, item.title)),
    // A failed check that covers a case is already listed as that case's failure.
    ...byRisk(manual).filter((check) => check.result?.status === 'fail' && !all.some((item) => item.manualCheck === check.id))
      .map((check) => named('Manual check failed', check.risk, `${check.id} ${check.title}`)),
    ...byRisk(pendingChecks(manual)).filter((check) => check.risk === 'H').map((check) => named('Manual check pending', check.risk, `${check.id} ${check.title}`)),
    NOT_A_CODE_REVIEW,
    ...(reportPath ? [`Full report: ${reportPath}`] : []),
    `Full report command: ${command}`,
  ].join('\n') + '\n'
}

/** The neutral GitHub check for a testing review: separate from the code review's check, never a verdict. */
export function testingCheckOf(review: Review) {
  const all = byRisk(cases(review))
  const manual = checks(review)
  const pending = pendingChecks(manual)
  return {
    name: `ReviewKit ${TESTING_NAME}`, head_sha: review.subject.head, status: 'completed', conclusion: 'neutral',
    external_id: `reviewkit-testing:${review.subject.repository}:${review.reviewId}`,
    output: {
      title: testingOutcome(review),
      summary: [
        `${NOT_A_CODE_REVIEW} Advisory; no approval or merge gate.`,
        all.map((item) => `- [${item.risk}] ${plain(item.title)}: ${OUTCOME_WORDS[outcomeOf(item, manual)]}`).join('\n'),
        pending.length ? `Manual checks pending or skipped:\n${byRisk(pending).map((check) => `- [${check.risk}] ${check.id}: ${plain(check.title)}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n'),
    },
  }
}

/** The cross-field rules a v0.8 testing review must meet beyond its schema. */
export function testingReviewProblems(review: Review): string[] {
  const problems: string[] = []
  const all = cases(review)
  const manual = checks(review)
  if (review.findings.length) problems.push('a testing review has no findings')
  if (review.changes?.length || review.readingGuide?.length) problems.push('a testing review has no changes or reading guide')
  if (review.presentation?.trivial) problems.push('a testing review has no trivial line')
  if (!review.summary?.length) problems.push('a testing review needs summary bullets saying what the change should do')
  if (!all.length) problems.push('a testing review needs at least one case')
  if (new Set(all.map((item) => item.id)).size !== all.length) problems.push('testing case ids must be unique')
  for (const item of all) {
    if (item.probe !== 'notProbed' && !item.evidence?.trim()) problems.push(`${item.id}: a probed case needs evidence`)
    if (item.manualCheck && !manual.some((check) => check.id === item.manualCheck)) problems.push(`${item.id}: manualCheck ${item.manualCheck} is not one of the manual checks`)
  }
  problems.push(...manualCheckProblems(manual))
  if (review.presentation?.localHead !== undefined && review.presentation.localHead !== review.subject.head) problems.push('presentation.localHead must match subject.head')
  if (review.phase === 'final' && /^\*\*Hand-off:\*\* pending/m.test(review.presentation?.header ?? '')) problems.push('a final review cannot have a pending hand-off')
  if (review.verdict.fastApproval) problems.push('a testing review has no fast approval')
  if (review.scope) problems.push('a testing review does not measure scope')
  return problems
}

/** Problems with a testing run's report.md: what `check report` checks instead of the code-review sections. */
export function testingReportProblems(report: string, review: Review): string[] {
  const problems: string[] = []
  const lines = report.split(/\r?\n/)
  if (lines[0] !== testingHeading(review)) problems.push(`missing the ${TESTING_NAME} heading`)
  if (lines[1] !== `**${testingOutcome(review)}**`) problems.push('the outcome line does not agree with the cases')
  if (!report.includes(NOT_A_CODE_REVIEW)) problems.push('missing the line saying this is not a code review')
  if (/nothing blocks|no asks|\d+ blockers? ·/i.test(report)) problems.push('a testing report must not carry a code-review verdict')
  for (const item of cases(review)) if (!report.includes(plain(item.title))) problems.push(`case ${item.id} is missing from the report`)
  if (checks(review).length && !report.includes('[Manual testing checklist](checklist.md)')) problems.push('missing the checklist link')
  if (report !== renderTestingReview(review)) problems.push('report.md differs from the rendered view of review.json')
  return problems
}
