import Ajv from 'ajv'
import reviewSchema from '../../../spec/review.schema.json'
import statsSchema from '../../../spec/stats.schema.json'
import legacyReview from '../../fixtures/review.json'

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

  it('carries a review subject kind from v0.6, with a PR number only for a pull request', async () => {
    const { reviewProblems } = await import('../../../scripts/review/check-review')
    const base = { ...legacyReview, specVersion: '0.6', verification: { checked: 0, refuted: 0, notRun: 'off' }, level: 'standard', coverage: { complete: true, unchecked: [], skipped: [] } }
    const subject = (over: object) => ({ ...base, subject: { ...legacyReview.subject, ...over } })
    const commit = subject({ kind: 'commit', pullRequest: undefined })
    expect(reviewProblems(JSON.parse(JSON.stringify({ ...commit, reviewId: 'commit-0123456789ab-1', supersedes: undefined })))).toEqual([])
    expect(reviewProblems(subject({ kind: 'pullRequest' }))).toEqual([])
    expect(reviewProblems(subject({ kind: 'commit' }))).not.toEqual([])
    expect(reviewProblems(JSON.parse(JSON.stringify(subject({ kind: 'pullRequest', pullRequest: undefined }))))).not.toEqual([])
    expect(reviewProblems(base)).not.toEqual([])
    // Before v0.6 a subject is always a pull request, with no kind.
    expect(reviewProblems(legacyReview)).toEqual([])
    expect(reviewProblems({ ...legacyReview, subject: { ...legacyReview.subject, kind: 'pullRequest' } })).not.toEqual([])
  })
})
