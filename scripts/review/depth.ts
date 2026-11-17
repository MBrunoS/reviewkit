export type ReviewLevel = 'quick' | 'standard' | 'deep'

const defaultRiskPaths = /(?:^|[/._-])(?:auth|authentication|authorization|permissions?|tenancy|migrations?|schema|payments?)(?:[/._-]|$)/i

/**
 * Regex bullets in the project's optional "Risk paths" section. A bullet that
 * doesn't compile is skipped and reported with its line, so a typo can't stop
 * every review in the checkout.
 */
export function riskPathRules(notes: string): { patterns: RegExp[]; errors: string[] } {
  const patterns: RegExp[] = []
  const errors: string[] = []
  let inSection = false
  notes.split(/\r?\n/).forEach((line, i) => {
    const heading = /^#{1,2} (.*)$/.exec(line)
    if (heading) inSection = /^Risk paths\s*$/.test(heading[1])
    const bullet = inSection ? /^\s*-\s+`([^`]+)`/.exec(line) : null
    if (!bullet) return
    try {
      patterns.push(new RegExp(bullet[1]))
    } catch (e) {
      errors.push(`line ${i + 1}: Risk paths bullet \`${bullet[1]}\` is not a valid regex (${(e as Error).message})`)
    }
  })
  return { patterns, errors }
}

export const riskPatterns = (notes: string): RegExp[] => riskPathRules(notes).patterns

export function chooseDepth(places: number, paths: string[], patterns: RegExp[], override?: 'quick' | 'deep') {
  const risk = paths.find((path) => defaultRiskPaths.test(path) || patterns.some((pattern) => pattern.test(path)))
  const level: ReviewLevel = risk || places >= 16 ? 'deep' : places <= 3 ? 'quick' : 'standard'
  const reason = risk ? `risk path ${risk}` : `${places} separate diff locations`
  return override ? { level: override, reason: `--${override} override (automatic: ${level}, ${reason})` } : { level, reason }
}

/** A small patch can still warrant Deep checks while sharing one context. */
export function inlineExplanation(level: ReviewLevel, diffBytes: number): boolean {
  return level === 'quick' || (level === 'deep' && diffBytes <= 64 * 1024)
}

export interface InputEstimate {
  inputTokens: number
  samples: number
}

export interface UsageSample {
  level: ReviewLevel
  diffBytes: number
  inputTokens: number
}

/** With no past reviews to compare, a diff this big asks for confirmation. */
export const BIG_DIFF_BYTES = 200_000

/** Said wherever a token count is shown: the counts are raw, cache re-reads included. */
export const TOKEN_NOTE = 'Token counts are estimates, and they count cached re-reads at full size, though those cost much less.'

const median = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const levelName = (level: ReviewLevel) => level[0].toUpperCase() + level.slice(1)

export const formatBytes = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`)

/** "a big PR (300 KB of diff, 4× the usual size here)", or `null` when the diff isn't big. */
export function sizeNote(diffBytes: number, history: UsageSample[]): string | null {
  const sizes = history.map((sample) => sample.diffBytes)
  if (!sizes.length) return diffBytes >= BIG_DIFF_BYTES ? `a big PR (${formatBytes(diffBytes)} of diff)` : null
  const times = diffBytes / Math.max(median(sizes), 1)
  return times >= 2 ? `a big PR (${formatBytes(diffBytes)} of diff, ${Math.round(times)}× the usual size here)` : null
}

/** How a review's input compares with past reviews at the same level: "1.8× your usual Deep review here". */
export function compareToUsual(inputTokens: number, level: ReviewLevel, history: UsageSample[]): { times: number; text: string } | null {
  const same = history.filter((sample) => sample.level === level).map((sample) => sample.inputTokens)
  if (!same.length) return null
  const times = inputTokens / median(same)
  const what = `your usual ${levelName(level)} review here`
  return { times, text: times >= 0.8 && times <= 1.25 ? `about ${what}` : `${times.toFixed(1)}× ${what}` }
}

/** Typical input for a review at each level, used for its fixed part and when nothing here compares. */
const BASELINE: Record<ReviewLevel, number> = { quick: 150_000, standard: 650_000, deep: 1_500_000 }

/**
 * How much a past review's input scales to a diff of `diffBytes`: its fixed
 * part stays, the rest grows with the diff. A ratio, so stage and token
 * category breakdowns scale the same way as the total.
 */
export function scaleFactor(level: ReviewLevel, sampleInput: number, sampleDiffBytes: number, diffBytes: number): number {
  if (sampleInput <= 0) return 1
  // Planning, setup and validation have a cost even when the patch is small.
  const fixed = Math.min(BASELINE[level], sampleInput)
  return (fixed + (sampleInput - fixed) * (diffBytes + 16_384) / (sampleDiffBytes + 16_384)) / sampleInput
}

/**
 * Ask only when this review is unusual: twice the usual at its level, or,
 * with nothing to compare, a big diff. A normal review starts without a question.
 */
export function confirmation(inputTokens: number, level: ReviewLevel, diffBytes: number, history: UsageSample[]) {
  const usual = compareToUsual(inputTokens, level, history)
  const size = sizeNote(diffBytes, history)
  const confirm = usual ? usual.times >= 2 : diffBytes >= BIG_DIFF_BYTES
  const why = !confirm ? null : usual ? `${usual.text}${size ? `, because it's ${size}` : ''}` : `${size}, with no past ${levelName(level)} review here to compare`
  return { usual: usual?.text ?? null, size, confirm, why }
}

/** The whole-review model: past total input at this level, scaled by diff size. */
export function estimateInput(level: ReviewLevel, diffBytes: number, history: UsageSample[]) {
  const comparable = history.filter((sample) => sample.level === level)
    .map((sample) => sample.inputTokens * scaleFactor(level, sample.inputTokens, sample.diffBytes, diffBytes))
    .sort((a, b) => a - b)
  const predicted = comparable.length ? comparable[Math.floor(comparable.length / 2)] : BASELINE[level] + 12 * diffBytes
  const inputTokens = Math.ceil(predicted / 1_000) * 1_000
  return { inputTokens, samples: comparable.length, ...confirmation(inputTokens, level, diffBytes, history) }
}
