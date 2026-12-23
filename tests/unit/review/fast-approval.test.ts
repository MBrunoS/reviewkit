import { describe, expect, it } from 'vitest'
import { fastApprovalMarkdownProblems } from '../../../scripts/review/check-report'
import { reviewProblems, verdictOf, type Review } from '../../../scripts/review/check-review'
import { addedLines, fastApprovalLine, fastApprovalOf, type FastApprovalChecks, type FastApprovalInput } from '../../../scripts/review/fast-approval'
import { mergeSettings } from '../../../scripts/review/settings'

const input: FastApprovalInput = {
  sourceLines: [{ path: 'src/task.ts', lines: [[10, 12], [20, 21]] }],
  testLines: [{ path: 'src/task.test.ts', lines: [[25, 27]] }],
  removedBehaviour: false,
  riskySignal: false,
  incomplete: false,
}

const checks: FastApprovalChecks = {
  claims: 'checked',
  risk: 'clear',
  removedBehaviour: 'clear',
  testCoverage: [
    { path: 'src/task.ts', startLine: 10, endLine: 11, testPath: 'src/task.test.ts', testLine: 25 },
    { path: 'src/task.ts', startLine: 12, endLine: 12, testPath: 'src/task.test.ts', testLine: 26 },
    { path: 'src/task.ts', startLine: 20, endLine: 21, testPath: 'src/task.test.ts', testLine: 27 },
  ],
}

it('keeps the switch off for existing settings and validates explicit opt-ins', () => {
  expect(mergeSettings({}).liteFastApproval).toBe(false)
  expect(mergeSettings({ liteFastApproval: true }).liteFastApproval).toBe(true)
  expect(() => mergeSettings({ liteFastApproval: 'true' })).toThrow('liteFastApproval must be a boolean')
})

describe('fast approval evidence', () => {
  it('requires all changed lines to be linked to changed tests', () => {
    expect(fastApprovalOf(input, checks, [], false)).toEqual({ outcome: 'ready', reasons: [] })
    expect(fastApprovalOf(input, { ...checks, testCoverage: checks.testCoverage.slice(0, 2) }, [], false))
      .toEqual({ outcome: 'closer-look', reasons: ['uncovered-change'] })
    const unchangedTest = [{ ...checks.testCoverage[0], testLine: 24 }, ...checks.testCoverage.slice(1)]
    expect(fastApprovalOf(input, { ...checks, testCoverage: unchangedTest }, [], false).reasons).toEqual(['uncovered-change'])
    const spansUnchangedSource = [{ ...checks.testCoverage[0], endLine: 21 }]
    expect(fastApprovalOf(input, { ...checks, testCoverage: spansUnchangedSource }, [], false).reasons).toEqual(['uncovered-change'])
    expect(fastApprovalOf({ ...input, testLines: [] }, checks, [], false).reasons).toEqual(['uncovered-change'])
  })

  it('does not mistake removal gaps for added test coverage', () => {
    expect(addedLines([
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -8 +7,0 @@',
      '-old',
      '@@ -10,0 +10,2 @@',
      '+one',
      '+two',
    ].join('\n'))).toEqual([{ path: 'a.ts', lines: [[10, 11]] }])
  })

  it('fails closed on findings, removed behaviour, risky signals, unchecked claims and incomplete checks', () => {
    expect(fastApprovalOf(input, checks, [{ category: 'Should fix' }], false))
      .toEqual({ outcome: 'closer-look', reasons: ['should-fix'] })
    expect(fastApprovalOf(input, { ...checks, removedBehaviour: 'found' }, [], false).reasons).toEqual(['removed-behaviour'])
    expect(fastApprovalOf({ ...input, removedBehaviour: true }, checks, [], false).reasons).toEqual(['removed-behaviour'])
    expect(fastApprovalOf(input, { ...checks, claims: 'unchecked' }, [], false).reasons).toEqual(['unchecked-claim'])
    expect(fastApprovalOf({ ...input, claimsIncomplete: true }, checks, [], false).reasons).toEqual(['unchecked-claim'])
    expect(fastApprovalOf({ ...input, riskySignal: true }, checks, [], false).reasons).toEqual(['risky-signal'])
    expect(fastApprovalOf(input, checks, [], true).reasons).toEqual(['incomplete-review'])
    expect(fastApprovalOf(input, {}, [], false)).toEqual({
      outcome: 'closer-look', reasons: ['unchecked-claim', 'incomplete-review', 'uncovered-change'],
    })
  })
})

it('checks the exact generated line and its position without reserving legacy prose', () => {
  const verdict = '**0 blockers · 0 should fix · 0 test improvements · 0 follow-ups**: nothing blocks; no asks'
  const ready = fastApprovalOf(input, checks, [], false)
  const removed = fastApprovalOf({ ...input, removedBehaviour: true }, checks, [], false)
  expect(fastApprovalLine(removed)).toContain('removed behaviour')
  expect(fastApprovalLine(removed)).toContain('--standard')
  expect(fastApprovalMarkdownProblems(`${verdict}\n\n${fastApprovalLine(removed)}\n`, removed)).toEqual([])
  expect(fastApprovalMarkdownProblems(`${verdict}\n\n${fastApprovalLine(ready)}\n`, removed)).toHaveLength(1)
  expect(fastApprovalMarkdownProblems(`${verdict}\n\nHeader\n\n${fastApprovalLine(ready)}\n`, ready)).toHaveLength(1)
  expect(fastApprovalMarkdownProblems(`${verdict}\n\n${fastApprovalLine(ready)}\n`, undefined)).toHaveLength(1)
  expect(fastApprovalMarkdownProblems(`${verdict}\n\n**Needs a closer look** at the timeout case.\n`, undefined)).toEqual([])
})

it('rejects inconsistent standalone structured verdicts', () => {
  const review: Review = {
    specVersion: '1.0', purpose: 'codeReview', reviewId: '7-1', phase: 'draft', mode: 'interactive', level: 'lite',
    subject: { repository: 'example/project', kind: 'pullRequest', pullRequest: 7, base: 'a'.repeat(40), head: 'b'.repeat(40) },
    verdict: { ...verdictOf([]), producedBy: { tool: 'reviewkit', version: '0.2.0' }, fastApproval: { outcome: 'ready', reasons: [] } },
    findings: [], provenance: {}, verification: { checked: 0, refuted: 0, notRun: 'Lite' },
    coverage: { complete: true, unchecked: [], skipped: [] },
    title: 'Save tasks', summary: [], changes: [], readingGuide: [], manualChecks: [],
    presentation: { stageNotes: [], scopeUnknown: false, trivial: 'Trivial: wording only.' },
  }
  expect(reviewProblems(review)).toEqual([])
  expect(reviewProblems({ ...review, level: 'standard' })).toContain('verdict.fastApproval requires a Lite pull request review')
  const finding: Review['findings'][number] = {
    findingId: '00000000-0000-0000-0000-000000000001', category: 'Should fix', risk: 'M',
    path: 'src/task.ts', startLine: 10, endLine: 10,
    quote: 'return task', rule: 'retry-limit', evidence: { kind: 'claim', text: 'A timeout drops the task.' },
    title: 'Timeout drops the task', what: 'A timeout drops the task.', reason: 'The task is lost.', fix: 'Retry before giving up.',
  }
  expect(reviewProblems({
    ...review, findings: [finding], verdict: { ...review.verdict, ...verdictOf([finding]) },
  })).toContain('verdict.fastApproval does not agree with findings or coverage')
})
