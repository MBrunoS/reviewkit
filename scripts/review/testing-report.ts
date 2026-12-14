/**
 * The testing run's report (#59): the plan's cases with what probing them on
 * the running app showed, and the checks left for a person. A testing run's
 * report profile selects it (`TESTING_REPORT`, #122), as a code review's selects
 * report.ts. Apart from `renderTestingRun`, which writes a run's report, it is
 * pure: a complete v0.8 or v0.9 testing review in, Markdown or closeout lines out. It
 * never prints a code-review verdict: a testing review looks for no findings,
 * so "nothing blocks" would be a claim it can't make (NOT_A_CODE_REVIEW says so instead).
 */
import versionInfo from '../../package.json'
import type { Review } from './check-review'
import { reviewProblems, SUBJECT_KINDS, subjectLabel, verdictOf } from './check-review'
import { citationsOf, copiedTextProblem, GITHUB_ORIGIN } from './check-report'
import { budgetNote, budgetRowOf, tokensOf } from './budget'
import { isStoredLevel } from './depth'
import { uncheckedOf } from './evidence'
import { uncheckedNote } from './unchecked-note'
import { findingsOf } from './findings'
import { escapeInline } from './markdown'
import { manualCheckProblems, pendingChecks, type ManualCheck } from './manual-checklist'
import { withRecorded } from './manual'
import type { ReportView, RunRender } from './profiles'
import { checklistFor, inlineNote, plain as reportText, publish, renderReview, type Prose } from './report'
import type { Db } from './db'
import { recordArtifacts, reviewRecordOf, saveReviewRecord, stagesOf, type Run } from './run-records'
import { isPrTarget, kindOf, short } from './target'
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
  /** What the probe showed: required unless the case was not probed, then the reason it wasn't, unless a manual check covers it (the report guide asks for one or the other). */
  evidence?: string
  /** The manual check (M-number) that covers the case, when a person checks it. */
  manualCheck?: string
}

export type Outcome = 'failed' | 'worked' | 'unclear' | 'person' | 'untested'
export const OUTCOME_WORDS: Record<Outcome, string> = { failed: 'Failed', worked: 'Worked', unclear: "Couldn't tell", person: 'Left for a person', untested: 'Not tested' }
const RISKS = ['H', 'M', 'L']

const plain = (value: string) => escapeInline(value, { collapse: true, trim: true, pipes: true })
const singleLine = (value: string) => value.replace(/[\r\n\t]+/g, ' ').trim()

/** A case's outcome: its probe, or the result of the manual check that covers it. */
export function outcomeOf(item: TestingCase, checks: ManualCheck[]): Outcome {
  if (item.probe === 'defect') return 'failed'
  if (item.probe === 'confirmed') return 'worked'
  if (item.probe === 'inconclusive') return 'unclear'
  const check = item.manualCheck ? checks.find((c) => c.id === item.manualCheck) : undefined
  if (!check) return 'untested'
  return check.result?.status === 'fail' ? 'failed' : check.result?.status === 'pass' ? 'worked' : 'person'
}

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

/**
 * The QA report: the only Markdown view of a testing review. v0.9 puts what the
 * person must do first and keeps each case to a line; a v0.8 review keeps the
 * layout it was saved with, so its report.md still matches (`renderTestingReviewV08`).
 */
export function renderTestingReview(review: Review): string {
  if (review.specVersion === '0.8') return renderTestingReviewV08(review)
  const all = byRisk(cases(review))
  const manual = checks(review)
  const presentation = review.presentation!
  const outcome = (item: TestingCase) => outcomeOf(item, manual)
  const detail = (item: TestingCase) => {
    const check = item.manualCheck ? manual.find((c) => c.id === item.manualCheck) : undefined
    return (item.evidence ?? (check?.result?.notes || '')).trim()
  }
  const line = (item: TestingCase, text: string) => `- **[${item.risk}] ${plain(item.title)}**: ${text}`
  const failed = all.filter((item) => outcome(item) === 'failed')
  const failedChecks = byRisk(manual.filter((check) => check.result?.status === 'fail' && !failed.some((item) => item.manualCheck === check.id)))
  // Probed on the app: what was sent and what came back, one line each.
  const tried = all.filter((item) => item.probe !== 'notProbed' && outcome(item) !== 'failed')
  // Settled by a person's pass on a check that covers the case; a fail is under Failed.
  const byHand = all.filter((item) => item.probe === 'notProbed' && outcome(item) === 'worked')
  const untested = all.filter((item) => outcome(item) === 'untested')
  const pending = byRisk(pendingChecks(manual))
  const bare = (text: string) => plain(text).replace(/[.\s]+$/, '')
  const covers = (check: ManualCheck) => all.filter((item) => item.manualCheck === check.id).map((item) => plain(item.title))
  const sections = [
    `${testingHeading(review)}\n**${testingOutcome(review)}**`,
    manual.length ? `${checksLine(review)}. [Manual testing checklist](checklist.md)` : undefined,
    NOT_A_CODE_REVIEW,
    presentation.header,
    failed.length || failedChecks.length ? `## Failed\n${[
      ...failed.map((item) => `- **[${item.risk}] ${plain(item.title)}**\n  **Scenario:** ${plain(item.scenario)}\n  **What happened:** ${plain(detail(item)) || 'failed'}`),
      ...failedChecks.map((check) => `- **[${check.risk}] ${check.id}: ${plain(check.title)}** (checked by hand)\n  **Expected:** ${plain(check.expected)}\n  **What happened:** ${plain(check.result?.notes || 'failed')}`),
    ].join('\n')}` : undefined,
    pending.length ? `## Needs you\n${pending.map((check) =>
      `- **[${check.risk}] ${check.id}: ${plain(check.title)}** (${check.kind}). Expected: ${bare(check.expected)}${covers(check).length ? `. Covers: ${covers(check).map((title) => bare(title)).join('; ')}` : ''}.`).join('\n')}\n\nThe starting state and steps for each are in the checklist.` : undefined,
    tried.length ? `## What was tried\n${tried.map((item) => line(item, `${OUTCOME_WORDS[outcome(item)]}${detail(item) ? `. ${plain(detail(item))}` : ''}`)).join('\n')}` : undefined,
    byHand.length ? `## Checked by hand\n${byHand.map((item) => line(item, `${OUTCOME_WORDS[outcome(item)]}${detail(item) ? `. ${plain(detail(item))}` : ''}`)).join('\n')}` : undefined,
    untested.length ? `## Not tested\n${untested.map((item) => line(item, detail(item) ? plain(detail(item)) : 'no reason was recorded')).join('\n')}` : undefined,
    `## What it should do\n${(review.summary ?? []).map((line) => `- ${line}`).join('\n')}`,
    presentation.stageNotes.filter(Boolean).length ? `## Coverage\n${presentation.stageNotes.filter(Boolean).join('\n\n')}` : undefined,
    presentation.notes,
    presentation.usage,
  ]
  return sections.filter(Boolean).join('\n\n') + '\n'
}

/** The v0.8 QA report, as saved reviews were rendered: its Markdown is compared byte for byte. */
export function renderTestingReviewV08(review: Review): string {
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

/** The cross-field rules a v0.8 or v0.9 testing review must meet beyond its schema. */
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

const TESTING_ONLY_FIELDS: (keyof Prose)[] = ['details', 'focusReasons', 'settled', 'explainerDisagreements', 'trivial', 'liteChecks']

/**
 * A testing run's report (#59): a v0.8 or v0.9 review with its cases and manual
 * checks, and no findings. Called inside renderReport's transaction. A testing
 * run sends nothing to a verifier, so its verifier input is an empty batch.
 */
export function renderTestingRun(db: Db, run: Run, ws: string, { subject, title, prose, final, verificationInput }: RunRender): string {
  if (verificationInput !== undefined) return JSON.stringify({ model: null, candidates: [] })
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
    specVersion: '0.9',
    purpose: 'testing',
    reviewId: run.id,
    phase: final ? 'final' : 'draft',
    mode: final && (run.mode === 'interactive' || prose.confirmedBy?.trim()) ? 'interactive' : run.mode,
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
    unchecked.some((item) => item.required) ? `Incomplete: required work was not done (${unchecked.filter((item) => item.required).map((item) => reportText(item.what)).join('; ')})` : '',
    uncheckedNote(unchecked, reportText),
  ].filter(Boolean)
  const { checks, checklist } = checklistFor(ws, prose, saved, `${subjectLabel(review.subject)}: ${title}`, (list) => withRecorded(db, run, list))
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

/** The report a testing run's profile selects (profiles.ts): this module's views of a testing review, in place of a code review's. */
export const TESTING_REPORT: ReportView = {
  renderRun: renderTestingRun,
  render: renderTestingReview,
  reviewProblems: testingReviewProblems,
  // A testing run's report has no verdict, findings or reading guide: check its own sections instead.
  reportProblems: ({ report, exported }) => exported ? testingReportProblems(report, exported) : ['missing review.json for the testing report'],
  // A testing review measures no scope: it looks for no code findings, the scope one included.
  measuresScope: false,
  closeout: testingCloseout,
  githubCheck: testingCheckOf,
  // An empty SARIF run reads as clean, and uploading one can close earlier ReviewKit alerts.
  exportRefusal: (format) => format === 'github-check' ? undefined
    : `reviewkit export: --${format} carries code findings; a ${TESTING_NAME} review has none. Use render, closeout or --github-check.`,
  layout: 'cases',
  outcome: (review) => ({
    text: `${TESTING_NAME}, not a code review · ${testingOutcome(review)}`,
    failed: (review.testing?.cases ?? []).some((c) => outcomeOf(c, review.manualChecks ?? []) === 'failed') ||
      (review.manualChecks ?? []).some((check) => check.result?.status === 'fail'),
  }),
}
