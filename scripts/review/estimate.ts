/**
 * What a review will cost, worked out before it starts, from the per-stage
 * usage recorded for past reviews in this repository (history.ts).
 *
 * Each stage this run will do is estimated from past runs that did it, at the
 * same level and scope (full or incremental), scaled to this diff. Explain and
 * nearby are compared only with runs that ran them the same way (inline or in
 * a background subagent). The run's estimate is the sum over those stages, in
 * token categories. A stage with no comparable history falls back to the
 * whole-review model (`estimateInput`), and says so.
 *
 * Pure: history in, estimate out. run-start.ts prints and stores it; `usage`
 * and `compare` show it against what the run actually used.
 */
import { BIG_DIFF_BYTES, compareToUsual, levelName, sizeNote, type StoredLevel, type UsageSample } from './depth'
import { levelTraits } from './profiles'
import { estimateCost, formatAmount, tokenKinds, type Rates } from './rates'
import { STAGES as RUN_STAGES } from './runs'
import { inputOf, type Tokens } from './logs'
import { STAGES, type Stage, type UsageRow } from './attribution'

/**
 * How much a past review's input scales to a diff of `diffBytes`: its fixed
 * part (the level's typical input, profiles.ts) stays, the rest grows with the
 * diff. A ratio, so stage and token category breakdowns scale the same way as
 * the total.
 */
export function scaleFactor(level: StoredLevel, sampleInput: number, sampleDiffBytes: number, diffBytes: number): number {
  if (sampleInput <= 0) return 1
  // Planning, setup and validation have a cost even when the patch is small.
  const fixed = Math.min(levelTraits(level).typicalInput, sampleInput)
  return (fixed + (sampleInput - fixed) * (diffBytes + 16_384) / (sampleDiffBytes + 16_384)) / sampleInput
}

/**
 * A level that always confirms (Ultra) always asks. Others ask for a review
 * twice the usual cost or, with nothing to compare, a big diff.
 */
export function confirmation(inputTokens: number, level: StoredLevel, diffBytes: number, history: UsageSample[]) {
  const usual = compareToUsual(inputTokens, level, history)
  const size = sizeNote(diffBytes, history)
  if (levelTraits(level).alwaysConfirms) return { usual: usual?.text ?? null, size, confirm: true, why: `${levelName(level)} always requires confirmation` }
  const confirm = usual ? usual.times >= 2 : diffBytes >= BIG_DIFF_BYTES
  const why = !confirm ? null : usual ? `${usual.text}${size ? `, because it's ${size}` : ''}` : `${size}, with no past ${levelName(level)} review here to compare`
  return { usual: usual?.text ?? null, size, confirm, why }
}

/** The whole-review model: past total input at this level, scaled by diff size. */
export function estimateInput(level: StoredLevel, diffBytes: number, history: UsageSample[]) {
  const comparable = history.filter((sample) => sample.level === level)
    .map((sample) => sample.inputTokens * scaleFactor(level, sample.inputTokens, sample.diffBytes, diffBytes))
    .sort((a, b) => a - b)
  const predicted = comparable.length ? comparable[Math.floor(comparable.length / 2)] : levelTraits(level).typicalInput + 12 * diffBytes
  const inputTokens = Math.ceil(predicted / 1_000) * 1_000
  return { inputTokens, samples: comparable.length, ...confirmation(inputTokens, level, diffBytes, history) }
}

/** A finished run's recorded usage, as a source of per-stage history. */
export interface StageSample {
  pr: number
  level: StoredLevel
  incremental: boolean
  diffBytes: number
  /** Whether explain and nearby ran in the main session rather than a background subagent. */
  explainInline: boolean
  /** Run stages recorded as done. */
  done: string[]
  rows: UsageRow[]
}

export interface StageEstimate {
  stage: Stage
  /** Past runs this stage's estimate rests on. */
  samples: number
  /** Null when no comparable run did this stage. */
  tokens: Tokens | null
  /** The models those runs used for this stage, for the money estimate. */
  rows: Pick<UsageRow, 'agent' | 'model' | 'tokens'>[]
}

export interface CostEstimate {
  currency: string
  source: string
  asOf: string
  amount: number | null
  /** Why there is no amount, when there isn't one. */
  unavailable: string | null
  missingModels: string[]
  /** The models the estimate assumes, from the history it rests on. */
  models: string[]
}

export interface ReviewEstimate {
  schema: 1
  madeAt: string
  level: StoredLevel
  incremental: boolean
  diffBytes: number
  explainInline: boolean
  /** Run stages this run skips from the start: left out of the estimate. */
  skipped: string[]
  /**
   * `stages`: every stage this run does has history. `fallback`: some don't, so
   * the total is at least the whole-review model. `total`: no stage history at all.
   */
  basis: 'stages' | 'fallback' | 'total'
  inputTokens: number
  /** Fewest samples any stage rests on, or the whole-review model's. */
  samples: number
  /** Uncached input, cache writes, cache reads and output. Null unless every stage has history. */
  tokens: Tokens | null
  stages: StageEstimate[]
  missingStages: Stage[]
  wholeReview: { inputTokens: number; samples: number }
  usual: string | null
  size: string | null
  confirm: boolean
  why: string | null
  /** Present only when rates were supplied. */
  cost?: CostEstimate
}

export interface EstimateInput {
  secondExplain?: boolean
  lenses?: boolean
  level: StoredLevel
  incremental: boolean
  diffBytes: number
  explainInline: boolean
  /** Run stages skipped from the start, with or without reasons. */
  skip: Partial<Record<string, string>> | string[]
  /** Full-run totals, the samples the whole-review model and the confirmation rule use. */
  history: UsageSample[]
  stageHistory: StageSample[]
  rates?: Rates
  now?: Date
}

const zero = (): Tokens => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 })
const sum = (rows: { tokens: Tokens }[]) => {
  const total = zero()
  for (const { tokens } of rows) for (const kind of tokenKinds) total[kind] += tokens[kind]
  return total
}
const scaled = (tokens: Tokens, by: number): Tokens =>
  Object.fromEntries(tokenKinds.map((kind) => [kind, Math.round(tokens[kind] * by)])) as unknown as Tokens
const runStage = (stage: Stage) => (RUN_STAGES as readonly string[]).includes(stage)
/** Explain and nearby cost differently in a background subagent than in the main session. */
const routed = (stage: Stage) => stage === 'explain' || stage === 'nearby'

/** The stages a run with these skips will spend tokens in, in usage order. */
export function stagesToEstimate(skip: EstimateInput['skip'], secondExplain = false, lenses = false): Stage[] {
  const skipped = new Set(Array.isArray(skip) ? skip : Object.keys(skip))
  return STAGES.filter((stage) => !skipped.has(stage) && (stage !== 'second-explain' || secondExplain) && (stage !== 'lenses' || lenses))
}

export function estimateReview(input: EstimateInput): ReviewEstimate {
  const { level, incremental, diffBytes, explainInline, history, stageHistory, rates } = input
  const skipped = (Array.isArray(input.skip) ? input.skip : Object.keys(input.skip)).filter((stage) => runStage(stage as Stage))
  // Full and incremental reviews cost differently: never mix their samples.
  const comparable = stageHistory.filter((sample) => sample.level === level && sample.incremental === incremental)
  const stages = stagesToEstimate(skipped, input.secondExplain, input.lenses).map((stage): StageEstimate => {
    const candidates = comparable
      .filter((sample) => !runStage(stage) || (sample.done.includes(stage) && sample.rows.some((row) => row.stage === stage)))
      .filter((sample) => !routed(stage) || sample.explainInline === explainInline)
      .map((sample) => {
        const by = scaleFactor(level, inputOf(sum(sample.rows)), sample.diffBytes, diffBytes)
        const rows = sample.rows.filter((row) => row.stage === stage)
          .map(({ agent, model, tokens }) => ({ agent, model, tokens: scaled(tokens, by) }))
        return { rows, input: inputOf(sum(rows)) }
      })
      .sort((a, b) => a.input - b.input)
    const median = candidates[Math.floor(candidates.length / 2)]
    return { stage, samples: candidates.length, tokens: median ? sum(median.rows) : null, rows: median?.rows ?? [] }
  })
  const missingStages = stages.filter(({ tokens }) => tokens === null).map(({ stage }) => stage)
  const whole = estimateInput(level, diffBytes, history)
  const known = stages.filter(({ tokens }) => tokens)
  const knownInput = Math.ceil(inputOf(sum(known.map(({ tokens }) => ({ tokens: tokens! })))) / 1_000) * 1_000
  const basis = !known.length ? 'total' : missingStages.length ? 'fallback' : 'stages'
  // A stage with no history could cost anything: never estimate below the
  // whole-review model then, and leave the categories out.
  const inputTokens = basis === 'stages' ? knownInput : Math.max(whole.inputTokens, basis === 'fallback' ? knownInput : 0)
  const tokens = basis === 'stages' ? sum(known.map(({ tokens }) => ({ tokens: tokens! }))) : null
  const estimate: ReviewEstimate = {
    schema: 1, madeAt: (input.now ?? new Date()).toISOString(), level, incremental, diffBytes, explainInline, skipped,
    basis, inputTokens, samples: basis === 'stages' ? Math.min(...stages.map(({ samples }) => samples)) : whole.samples,
    tokens, stages, missingStages, wholeReview: { inputTokens: whole.inputTokens, samples: whole.samples },
    ...confirmation(inputTokens, level, diffBytes, history),
  }
  if (rates) {
    const rows = stages.flatMap(({ rows }) => rows)
    const cost = basis === 'stages' ? estimateCost({ rows }, rates) : { amount: null, missingModels: [] }
    estimate.cost = {
      currency: rates.currency, source: rates.source, asOf: rates.asOf, amount: cost.amount,
      unavailable: basis !== 'stages' ? `no per-stage history for ${missingStages.join(', ')}`
        : cost.missingModels.length ? `no rates for ${cost.missingModels.join(', ')}` : cost.amount === null ? 'no recorded tokens' : null,
      missingModels: cost.missingModels,
      models: [...new Set(rows.map(({ model }) => model))].sort(),
    }
  }
  return estimate
}

const formatK = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)
const samplesText = (n: number) => `${n} sample${n === 1 ? ', provisional' : 's'}`

/** The lines `run start` prints: the total, its categories, each stage's basis, and the optional money estimate. */
export function describeEstimate(estimate: ReviewEstimate): string[] {
  const { basis, inputTokens, usual, wholeReview, tokens, stages, missingStages, cost } = estimate
  const scope = estimate.incremental ? 'incremental' : 'full'
  const where = `${levelName(estimate.level)} ${scope} review(s)`
  const head = `Estimated input: ~${inputTokens.toLocaleString('en-US')} tokens${usual ? `, ${usual}` : ''}`
  const whole = wholeReview.samples
    ? `whole-review model, ${wholeReview.samples === 1 ? 'provisional, ' : ''}from ${wholeReview.samples} past full review(s) at this level`
    : 'rough guess: no past review at this level to compare'
  const lines = [`${head} (${basis === 'stages' ? `sum of ${stages.length} stages from per-stage history of past ${where}`
    : basis === 'fallback' ? `whole-review fallback: some stages have no per-stage history from past ${where}`
    : `${whole}; no per-stage history from ${where} here yet`})`]
  if (tokens) {
    lines.push(`  Uncached input ~${formatK(tokens.input)}, cache writes ~${formatK(tokens.cacheWrite)}, cache reads ~${formatK(tokens.cacheRead)}, output ~${formatK(tokens.output)}`)
  }
  if (basis !== 'total') {
    lines.push(`  By stage: ${stages.map(({ stage, samples, tokens }) =>
      tokens ? `${stage} ~${formatK(inputOf(tokens))} (${samplesText(samples)})` : `${stage} no history`).join(', ')}`)
  }
  if (basis === 'fallback') {
    const known = stages.reduce((total, { tokens }) => total + (tokens ? inputOf(tokens) : 0), 0)
    lines.push(`  No comparable history for ${missingStages.join(', ')}: the total is the larger of the whole-review model ` +
      `(~${wholeReview.inputTokens.toLocaleString('en-US')}; ${whole}) and the stages with history (~${formatK(known)}). Token categories are unavailable.`)
  }
  if (cost) {
    lines.push(cost.amount === null
      ? `  API-equivalent estimate unavailable: ${cost.unavailable}.`
      : `  API-equivalent estimate: ~${formatAmount(cost.amount)} ${cost.currency} at rates from ${cost.source} (${cost.asOf}), ` +
        `assuming the models past runs used (${cost.models.join(', ')}). Not a subscription charge.`)
  }
  return lines
}
