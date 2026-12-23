import { parseSummary, summaryMarkdown } from '../../../scripts/review/review-content'
import { renderReview } from '../../../scripts/review/report'
import { reviewProblems } from '../../../scripts/review/check-review'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import fixture from '../../fixtures/reviews/pr.json'
import type { Review } from '../../../scripts/review/check-review'

it('renders scope-finding prose from the JSON source rather than substituting defaults', () => {
  const review = structuredClone(fixture) as Review
  review.findings = [{ findingId: '11111111-1111-4111-8111-111111111111', category: 'Should fix', risk: 'M',
    rule: 'scope:expected-paths', evidence: { kind: 'proof', text: 'A path is outside scope.' },
    title: 'Explain the extra migration', what: 'An extra migration changes stored rows.', reason: 'The stated scope omits its effect.', fix: 'Document the migration decision.' }]
  expect(renderReview(review)).toContain('An extra migration changes stored rows.')
  expect(renderReview(review)).toContain('Document the migration decision.')
})

it('converts prose input into bullets and pinned change locations without a database', () => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40)
  const subject = { repository: 'example/tasks', kind: 'pullRequest' as const, head, base }
  const prose = `- Save once.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Retry | [src/task.ts:12-14](https://github.com/example/tasks/blob/${head}/src/task.ts#L12-L14) | Intent |\n`
  const content = parseSummary(prose, subject)
  expect(content.summary).toEqual(['Save once.'])
  expect(content.changes[0]).toEqual({ change: 'Retry', locations: [{ path: 'src/task.ts', startLine: 12, endLine: 14, revision: 'head' }], explainedBy: 'Intent' })
  expect(summaryMarkdown(content, subject, false)).toContain(`src/task.ts#L12-L14)`)
  const extra = parseSummary(prose + '\nAn additional review explanation.', subject)
  expect(summaryMarkdown(extra, subject, false)).toContain('An additional review explanation.')
  const section = parseSummary(prose + '\n## More context\n- Retain this note.', subject)
  expect(summaryMarkdown(section, subject, false)).toContain('## More context\n- Retain this note.')
  expect(() => parseSummary(prose.replace(head, 'c'.repeat(40)), subject)).toThrow(/pinned/)
})

it('accepts local locations and pins deleted-code links to base', () => {
  const subject = { repository: 'example/tasks', kind: 'pullRequest' as const, head: 'a'.repeat(40), base: 'b'.repeat(40) }
  const prose = `- Remove.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Remove | [src/old.ts:2](https://github.com/example/tasks/blob/${subject.base}/src/old.ts#L2), \`src/new.ts:3\` | Intent |`
  expect(parseSummary(prose, subject).changes[0].locations.map((l) => l.revision)).toEqual(['base', 'head'])
})

describe('standalone fixture renders', () => {
  const folder = join(__dirname, '../../fixtures/reviews')
  for (const name of readdirSync(folder).filter((name) => name.endsWith('.json'))) {
    it(`renders ${name} byte-for-byte and validates its complete contract`, () => {
      const review = JSON.parse(readFileSync(join(folder, name), 'utf8'))
      expect(reviewProblems(review)).toEqual([])
      expect(renderReview(review)).toBe(readFileSync(join(folder, name.replace('.json', '.md')), 'utf8'))
      const broken = structuredClone(review)
      delete broken.summary
      expect(reviewProblems(broken).length).toBeGreaterThan(0)
      if (broken.findings.length) {
        delete broken.findings[0].fix
        expect(reviewProblems(broken).length).toBeGreaterThan(0)
      }
    })
  }
})

it('round-trips an escaped pipe in a change cell, as GitHub tables require', () => {
  const head = 'a'.repeat(40)
  const subject = { repository: 'example/tasks', kind: 'pullRequest' as const, head, base: 'b'.repeat(40) }
  const prose = `- Guard.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Retry when \`a \\| b\` holds | [src/task.ts:12](https://github.com/example/tasks/blob/${head}/src/task.ts#L12) | Intent |\n`
  const content = parseSummary(prose, subject)
  expect(content.changes[0]).toMatchObject({ change: 'Retry when `a \\| b` holds', explainedBy: 'Intent' })
  expect(summaryMarkdown(content, subject, false)).toContain('| Retry when `a \\| b` holds |')
})
