import Ajv from 'ajv'
import reviewSchema from '../../../spec/review.schema.json'
import statsSchema from '../../../spec/stats.schema.json'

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
})
