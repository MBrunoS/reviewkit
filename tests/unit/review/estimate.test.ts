import { describeEstimate, estimateInput, estimateReview, type EstimateInput, type StageSample } from '../../../scripts/review/estimate'
import type { Rates } from '../../../scripts/review/rates'
import type { Stage, UsageRow } from '../../../scripts/review/attribution'
import { estimateAgainstActual } from '../../../scripts/review/usage-format'

const row = (stage: Stage, input: number, model = 'claude-test'): UsageRow =>
  ({ stage, agent: 'claude', model, calls: 1, tokens: { input, cacheWrite: input, cacheRead: 10 * input, output: input / 10 } })
const sample = (over: Partial<StageSample> = {}, scale = 1): StageSample => ({
  pr: 1, level: 'standard', incremental: false, diffBytes: 10_000, explainInline: false,
  done: ['plan', 'explain', 'audit', 'execute', 'report', 'finish'],
  rows: [row('setup', 1000 * scale), row('plan', 2000 * scale), row('explain', 3000 * scale), row('audit', 2000 * scale),
    row('execute', 4000 * scale), row('report', 1000 * scale), row('finish', 500 * scale)],
  ...over,
})
const base = (over: Partial<EstimateInput> = {}): EstimateInput => ({
  level: 'standard', incremental: false, diffBytes: 10_000, explainInline: false,
  skip: { nearby: 'off', handoff: 'off' }, history: [], stageHistory: [sample({ pr: 1 }), sample({ pr: 2 }, 2)],
  now: new Date('2026-11-17T00:00:00Z'), ...over,
})
const rates: Rates = { currency: 'USD', source: 'Example rates', asOf: '2026-11-13',
  models: { 'claude-test': { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 } } }

describe('per-stage review estimate', () => {
  it('sums the stages this run will do, and changes when a skipped stage is turned on or off', () => {
    const withExecute = estimateReview(base())
    const withoutExecute = estimateReview(base({ skip: { nearby: 'off', handoff: 'off', execute: 'turned off' } }))
    expect(withExecute.basis).toBe('stages')
    expect(withoutExecute.basis).toBe('stages')
    expect(withExecute.stages.map(({ stage }) => stage)).toContain('execute')
    expect(withoutExecute.stages.map(({ stage }) => stage)).not.toContain('execute')
    expect(withoutExecute.skipped).toEqual(['nearby', 'handoff', 'execute'])
    expect(withExecute.inputTokens).toBeGreaterThan(withoutExecute.inputTokens)
    // The median of two samples is the larger: execute's 8000 uncached input, as much cache write and ten times as much cache read.
    expect(withExecute.inputTokens - withoutExecute.inputTokens).toBe(8000 * 12)
    expect(withExecute.tokens).toEqual({ input: 27_000, cacheWrite: 27_000, cacheRead: 270_000, output: 2700 })
  })

  it('keeps incremental and full histories apart', () => {
    const history = [sample({ pr: 1 }), sample({ pr: 2, incremental: true }, 0.1)]
    const full = estimateReview(base({ stageHistory: history }))
    const incremental = estimateReview(base({ stageHistory: history, incremental: true }))
    expect(full.samples).toBe(1)
    expect(incremental.samples).toBe(1)
    expect(incremental.inputTokens).toBeLessThan(full.inputTokens / 5)
    // With incremental history missing, an incremental run doesn't borrow full-run stages.
    const none = estimateReview(base({ stageHistory: [sample()], incremental: true }))
    expect(none.basis).toBe('total')
    expect(none.inputTokens).toBe(estimateInput('standard', 10_000, []).inputTokens)
  })

  it('compares explain only with runs that ran it the same way', () => {
    const inline = estimateReview(base({ explainInline: true }))
    expect(inline.basis).toBe('fallback')
    expect(inline.missingStages).toEqual(['explain'])
  })

  it('falls back visibly to the whole-review model when a stage has no history', () => {
    const history = [{ level: 'standard' as const, diffBytes: 10_000, inputTokens: 2_000_000 }]
    const estimate = estimateReview(base({ history, stageHistory: [sample({ done: ['plan', 'explain', 'audit', 'report', 'finish'] })] }))
    expect(estimate).toMatchObject({ basis: 'fallback', missingStages: ['execute'], tokens: null, inputTokens: 2_000_000 })
    const lines = describeEstimate(estimate).join('\n')
    expect(lines).toContain('execute no history')
    expect(lines).toContain('No comparable history for execute: the total is the larger of the whole-review model (~2,000,000; whole-review model, provisional, from 1 past full review(s) at this level) and the stages with history (~')
    expect(lines).toMatch(/^Estimated input: ~2,000,000 tokens, about your usual Standard review here \(whole-review fallback: some stages have no per-stage history from past Standard full review\(s\)\)/)
    expect(lines).not.toContain('Uncached input')
  })

  it('says how many samples each stage rests on and marks single samples provisional', () => {
    const lines = describeEstimate(estimateReview(base({ stageHistory: [sample()] })))
    expect(lines[0]).toMatch(/^Estimated input: ~\d[\d,]* tokens \(sum of 8 stages from per-stage history of past Standard full review\(s\)\)$/)
    expect(lines[1]).toBe('  Uncached input ~14k, cache writes ~14k, cache reads ~135k, output ~1k')
    expect(lines[2]).toContain('plan ~24k (1 sample, provisional)')
    expect(describeEstimate(estimateReview(base())).join('\n')).toContain('plan ~48k (2 samples)')
  })

  it('keeps the confirmation rule: twice the usual, or a big diff with nothing to compare', () => {
    const history = [{ level: 'standard' as const, diffBytes: 10_000, inputTokens: 50_000 }]
    expect(estimateReview(base({ history }))).toMatchObject({ confirm: true, why: expect.stringContaining('your usual Standard review here') })
    expect(estimateReview(base({ history: [{ ...history[0], inputTokens: 250_000 }] }))).toMatchObject({ confirm: false })
    expect(estimateReview(base({ stageHistory: [], diffBytes: 300_000 }))).toMatchObject({ basis: 'total', confirm: true })
  })

  it('adds a money estimate only with explicit rates, with its assumptions, and not for unknown models', () => {
    expect(estimateReview(base()).cost).toBeUndefined()
    expect(describeEstimate(estimateReview(base())).join('\n')).not.toContain('API-equivalent')
    const priced = estimateReview(base({ rates }))
    expect(priced.cost).toMatchObject({ currency: 'USD', source: 'Example rates', asOf: '2026-11-13', models: ['claude-test'], unavailable: null })
    expect(priced.cost!.amount).toBeCloseTo((27_000 * 3 + 27_000 * 3.75 + 270_000 * 0.3 + 2700 * 15) / 1e6)
    expect(describeEstimate(priced).at(-1)).toBe('  API-equivalent estimate: ~0.30 USD at rates from Example rates (2026-11-13), ' +
      'assuming the models past runs used (claude-test). Not a subscription charge.')
    const unknown = estimateReview(base({ rates, stageHistory: [sample({ rows: [...sample().rows, row('audit', 10, 'other-model')] })] }))
    expect(unknown.cost).toMatchObject({ amount: null, missingModels: ['other-model'], unavailable: 'no rates for other-model' })
    const fallback = estimateReview(base({ rates, stageHistory: [] }))
    expect(fallback.cost).toMatchObject({ amount: null })
    expect(describeEstimate(fallback).at(-1)).toMatch(/^ {2}API-equivalent estimate unavailable: no per-stage history for /)
  })

  it('shows the stored estimate against what the run used', () => {
    const estimate = estimateReview(base({ rates }))
    const rows = [row('setup', 1000), row('plan', 3000), row('nearby', 100)]
    const total = { calls: 3, tokens: { input: 4100, cacheWrite: 4100, cacheRead: 41_000, output: 410 } }
    const lines = estimateAgainstActual(estimate, { pr: 1, start: 'now', sessions: { claude: 1, codex: 0 }, rows, total })
    expect(lines[0]).toBe('Estimate at run start (from per-stage history, fewest samples 2): input ~324k estimated, 49k used (0.15× the estimate)')
    expect(lines[1]).toBe('  uncached ~27k estimated, 4k used; cache writes ~27k estimated, 4k used; cache reads ~270k estimated, 41k used; output ~3k estimated, 410 used')
    expect(lines[2]).toContain('plan ~48k estimated, 36k used')
    expect(lines[2]).toContain('nearby not estimated, 1k used')
    expect(lines[2]).toContain('execute ~96k estimated, 0 used')
    expect(lines[3]).toBe('  API-equivalent estimate at run start: ~0.30 USD at rates from Example rates (2026-11-13). Not a subscription charge.')
  })
})
