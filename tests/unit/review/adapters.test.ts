import { sarifOf, checkOf, inlineReviewOf, inlineProblems } from '../../../scripts/review/adapters'
import { closeoutLines, verdictLine } from '../../../scripts/review/delivery'
import { verdictOf } from '../../../scripts/tui/model'
import { renderReview } from '../../../scripts/review/report'
import fixture from '../../fixtures/reviews-v0.7/pr.json'
import type { CodeFinding, Review } from '../../../scripts/review/check-review'

const review = (): Review => structuredClone(fixture) as Review

it('maps every active category and its stable rule to SARIF with encoded source locations', () => {
  const input = review()
  input.findings = ['Blocker', 'Should fix', 'Test improvement', 'Follow-up'].map((category, index) => ({
    ...input.findings[0], findingId: `11111111-1111-4111-8111-${String(index).padStart(12, '0')}`, category,
    path: 'src/a #é.ts', evidence: { kind: 'proof', text: 'Reproduced.' },
  })) as Review['findings']
  const sarif = sarifOf(input)
  expect(sarif.version).toBe('2.1.0')
  expect(sarif.runs[0].results.map((result) => result.level)).toEqual(['error', 'warning', 'note', 'note'])
  expect(sarif.runs[0].results[0].locations?.[0].physicalLocation.artifactLocation.uri).toBe('src/a%20%23%C3%A9.ts')
  expect(sarif.runs[0].results[0].ruleId).toBe(input.findings[0].rule)
  expect(sarifOf(input)).toEqual(sarif)
  expect(sarif.runs[0].versionControlProvenance[0].revisionId).toBe(input.subject.head)
})

it('omits disputed findings from delivery and keeps checks neutral even with blockers', () => {
  const input = review()
  input.findings.push({ ...input.findings[0] as CodeFinding, category: 'Blocker', findingId: '22222222-2222-4222-8222-222222222222', evidence: { kind: 'proof', text: 'Reproduced.' } })
  const disputed = { ...input.findings[0], findingId: '33333333-3333-4333-8333-333333333333', verification: { model: 'gpt-6.2-sol', outcome: 'disputed' as const } }
  input.findings.push(disputed)
  expect(checkOf(input).conclusion).toBe('neutral')
  expect(checkOf(input).output.summary).toContain('Reading guide')
  expect(sarifOf(input).runs[0].results).toHaveLength(2)
  expect(inlineReviewOf(input).comments).toHaveLength(2)
  expect(inlineReviewOf(input)).not.toHaveProperty('event')
  expect(inlineReviewOf(input).commit_id).toBe(input.subject.head)
})

it('checks inline locations against actual right-side diff ranges and refuses non-PR subjects', () => {
  const input = review()
  const diff = 'diff --git a/src/task.ts b/src/task.ts\n--- a/src/task.ts\n+++ b/src/task.ts\n@@ -10,3 +10,3 @@\n context\n-old\n+new\n context\n'
  expect(inlineProblems(input, diff)).toEqual([])
  expect(inlineProblems(input, diff.replace('+10,3', '+20,3'))).toContain('src/task.ts:12 is outside the reviewed diff')
  input.subject = { ...input.subject, kind: 'commit', pullRequest: undefined }
  expect(() => inlineReviewOf(input)).toThrow(/pull request/)
})

it('prints fixed closeout lines, every ask once, and a command for the full report', () => {
  const text = closeoutLines(review(), '/tmp/report.md')
  expect(text).toContain('0 blockers · 1 should fix')
  expect(text).toContain('- Should fix [H]: A retry can save twice (src/task.ts:12)')
  expect(text).toContain('Full report: /tmp/report.md')
  expect(text).toContain('reviewkit report 7-1 --show')
})

it('counts one of each category in the singular in the closeout, and keeps report.md\'s v0.7 wording', () => {
  const input = review()
  input.verdict = { ...input.verdict, blocking: true, counts: { Blocker: 1, 'Should fix': 1, 'Test improvement': 1, 'Follow-up': 1 } }
  const line = '1 blocker · 1 should fix · 1 test improvement · 1 follow-up'
  expect(closeoutLines(input)).toContain(`${line}: recommend requesting changes`)
  // report.md is compared with a re-render of saved reviews, so its wording changes only with the spec version.
  expect(renderReview(input)).toContain('**1 blockers · 1 should fix · 1 test improvements · 1 follow-ups**: recommend requesting changes')
  input.verdict.counts = { Blocker: 2, 'Should fix': 0, 'Test improvement': 2, 'Follow-up': 0 }
  expect(closeoutLines(input)).toContain('2 blockers · 0 should fix · 2 test improvements · 0 follow-ups')
})

it('says a failed manual check in every verdict, never "nothing blocks" over it, and lists it in closeout (#158)', () => {
  const input = review()
  input.findings = []
  input.verdict = { ...input.verdict, blocking: false, counts: { Blocker: 0, 'Should fix': 0, 'Test improvement': 0, 'Follow-up': 0 } }
  const check = {
    id: 'M1', title: 'Saving twice keeps one task', risk: 'H' as const, kind: 'web' as const, startingState: 'A task list with one task.',
    steps: ['Press save twice.'], expected: 'One task.', breakCondition: { notApplicable: 'Nothing to break.' },
  }
  input.manualChecks = [{ ...check, result: { status: 'pass', notes: '' } }]
  expect(verdictLine(input)).toMatch(/: nothing blocks; no asks$/)
  expect(verdictOf(input).tone).toBe('good')
  input.manualChecks = [{ ...check, result: { status: 'fail', notes: 'two tasks', checkedBy: 'via the CLI' } }]
  expect(verdictLine(input)).toMatch(/: 1 manual check failed; no asks$/)
  expect(verdictOf(input)).toMatchObject({ text: expect.stringMatching(/^1 manual check failed · /), tone: 'bad' })
  const text = closeoutLines(input)
  expect(text).not.toContain('nothing blocks')
  expect(text).toContain('- Failed manual check M1 [H]: Saving twice keeps one task (two tasks)')
  const report = renderReview(input)
  expect(report).toMatch(/\*\*: \*\*1 manual check failed\*\*; no asks$/m)
  expect(report).toContain('## Failed manual checks\n- **M1** [H] Saving twice keeps one task: two tasks (via the CLI)')
})

it('writes a finding in the inline review and SARIF as the TUI shows it: kind, title, What, Why, Where, Fix, Evidence', () => {
  const input = review()
  input.findings = [{ ...input.findings[0] as CodeFinding, endLine: 14 }]
  const body = inlineReviewOf(input).comments[0].body
  expect(body).toBe([
    'Should fix · high risk',
    '**A retry can save twice**',
    '**What:** Save again after a timeout.',
    '**Why:** The reviewer must verify deduplication.',
    `**Where:** ${body.match(/\*\*Where:\*\* (.*)/)![1]}`,
    '**Fix:** Deduplicate requests with a stable key.',
    '**Evidence:** Two retries may save two tasks. (claim)',
  ].join('\n\n'))
  expect(body).toMatch(/\*\*Where:\*\* .*src\/task\.ts.*12.*14/)
  const result = sarifOf(input).runs[0].results[0]
  expect(result.message.markdown).toBe(body)
  expect(result.message.text).toBe(['A retry can save twice', 'Save again after a timeout.', 'The reviewer must verify deduplication.', 'Deduplicate requests with a stable key.', 'Two retries may save two tasks.'].join('\n'))
})
