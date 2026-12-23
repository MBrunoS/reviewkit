import Ajv from 'ajv'
import reviewSchema from '../../../spec/review.schema.json'
import statsSchema from '../../../spec/stats.schema.json'
import review from '../../fixtures/reviews/pr.json'

// Ajv's strict mode logs a warning (strictTypes) for a keyword whose type it can't infer.
// The CLI compiles these schemas on every command, so a warning shows up every time.
describe('JSON schemas', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([['review', reviewSchema], ['stats', statsSchema]])('compiles the %s schema with the CLI’s Ajv options without warnings', (_name, schema) => {
    const logged: unknown[][] = []
    const logger = { log: () => {}, warn: (...args: unknown[]) => logged.push(args), error: (...args: unknown[]) => logged.push(args) }
    new Ajv({ allErrors: true, logger }).compile(schema)
    expect(logged).toEqual([])
  })

  it('validates a review and a stats document without logging', async () => {
    const warn = vi.spyOn(console, 'warn')
    const error = vi.spyOn(console, 'error')
    vi.resetModules()
    const { reviewProblems } = await import('../../../scripts/review/check-review')
    const { statsProblems } = await import('../../../scripts/review/stats-export')
    expect(reviewProblems({})).not.toEqual([])
    expect(statsProblems({})).not.toEqual([])
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('carries a review subject kind, with a PR number only for a pull request', async () => {
    const { reviewProblems } = await import('../../../scripts/review/check-review')
    const subject = (over: object) => ({ ...review, subject: { ...review.subject, ...over } })
    const commit = subject({ kind: 'commit', pullRequest: undefined })
    expect(reviewProblems(JSON.parse(JSON.stringify({ ...commit, reviewId: 'commit-0123456789ab-1', supersedes: undefined })))).toEqual([])
    expect(reviewProblems(review)).toEqual([])
    expect(reviewProblems(subject({ kind: 'commit' }))).not.toEqual([])
    expect(reviewProblems(JSON.parse(JSON.stringify(subject({ kind: 'pullRequest', pullRequest: undefined }))))).not.toEqual([])
    expect(reviewProblems(JSON.parse(JSON.stringify(subject({ kind: undefined }))))).not.toEqual([])
  })

  it('reads one version of the spec, 1.0', async () => {
    const { reviewProblems } = await import('../../../scripts/review/check-review')
    expect(review.specVersion).toBe('1.0')
    for (const specVersion of ['0.9', '0.7', '0.1', '1', '2.0']) expect(reviewProblems({ ...review, specVersion }).join('\n')).toContain('specVersion')
  })
})
