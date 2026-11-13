import { verdictOf, type Review } from '../../../scripts/review/check-review'
import { renderRecord } from '../../../scripts/review/report'
import type { RenderableReview } from '../../../scripts/review/state'

const findings: Review['findings'] = [{
  findingId: '42-1-F1', category: 'Should fix', risk: 'M', rule: 'Retry safety',
  path: 'src/task.ts', startLine: 12, endLine: 12, quote: 'return save(task)',
  evidence: { kind: 'claim', text: 'A retry can save a second task.' },
}]

function record(overrides: Partial<RenderableReview> = {}): RenderableReview {
  return {
    review: {
      specVersion: '0.3', reviewId: '42-1', phase: 'final', mode: 'interactive',
      subject: { repository: 'example/tasks', pullRequest: 42, base: 'b'.repeat(40), head: 'a'.repeat(40) },
      verdict: { ...verdictOf(findings), producedBy: { tool: 'reviewkit', version: '0.2.0' } },
      findings, provenance: {},
    },
    title: 'Save tasks',
    prose: {
      summary: '- Save tasks on submission.',
      details: { '42-1-F1': { what: 'Retry a save.', reason: 'A second task can appear.', fix: 'Deduplicate submissions.' } },
    },
    stageNotes: ['Skipped: execute (off)'],
    scopeUnknown: false,
    ...overrides,
  }
}

it('renders a stored final review with its pinned finding', () => {
  expect(renderRecord(record())).toMatchInlineSnapshot(`
    "# Review: PR #42, Save tasks
    **0 blockers · 1 should fix · 0 test improvements · 0 follow-ups**: nothing blocks; **1 ask** before approving

    Skipped: execute (off)

    ## What this PR does
    - Save tasks on submission.

    ## Should fix
    - **[M] Retry safety**
      **What happens:** Retry a save.
      **Evidence:** [src/task.ts:12](https://github.com/example/tasks/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/src/task.ts#L12) · A retry can save a second task.
      **Why ask before approving:** A second task can appear.
      **Fix:** Deduplicate submissions.
    "
  `)
})

it('renders a stored trivial review with unknown scope', () => {
  const { review } = record()
  expect(renderRecord(record({
    review: { ...review, findings: [], verdict: { ...review.verdict, ...verdictOf([]) } },
    prose: { trivial: 'Trivial: a wording change.' }, scopeUnknown: true,
  }))).toMatchInlineSnapshot(`
    "Trivial: a wording change. Scope could not be checked because there was no unambiguous expected path list.
    "
  `)
})
