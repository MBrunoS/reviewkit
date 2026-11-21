import type { RenameGroup } from './mechanical'
import type { SharedPath } from './shared-paths'
import { pathRules } from './path-rules'

/** The levels a new review runs at. Each does different work, not only with a different model. */
export const LEVELS = ['lite', 'standard', 'deep', 'ultra'] as const
export type ReviewLevel = (typeof LEVELS)[number]
/** Levels a recorded run may carry: Quick runs from before Lite stay as history. */
export const STORED_LEVELS = [...LEVELS, 'quick'] as const
export type StoredLevel = (typeof STORED_LEVELS)[number]
export const isStoredLevel = (level: string): level is StoredLevel => (STORED_LEVELS as readonly string[]).includes(level)

/** The level flags `run start`, `review --headless` and `watch` accept. `--quick` is a deprecated alias for `--lite`. */
export const LEVEL_FLAGS = ['lite', 'standard', 'deep', 'ultra', 'quick'] as const
export const QUICK_DEPRECATION = 'warning: --quick is deprecated and now runs a Lite review; use --lite. --quick will be removed in a later release.'

/**
 * The level override the flags ask for, or undefined for automatic routing.
 * More than one flag is a usage error; `--quick` maps to Lite.
 */
export function levelOverride(values: Record<string, unknown>, warn: (message: string) => void = console.error): { level?: ReviewLevel; error?: string } {
  const set = LEVEL_FLAGS.filter((flag) => values[flag] === true)
  if (set.length > 1) return { error: `choose one of ${LEVEL_FLAGS.filter((f) => f !== 'quick').map((f) => `--${f}`).join(', ')}` }
  if (!set.length) return {}
  if (set[0] === 'quick') warn(QUICK_DEPRECATION)
  return { level: set[0] === 'quick' ? 'lite' : set[0] }
}

/** Said when routing picks Deep for a risk path. #62 owns what Ultra adds; keep this line in step with it. */
export const ULTRA_HINT = 'Ultra is available with --ultra: it is never picked automatically, runs the Deep workflow with its own budget and can also run a diff-scoped mutation check. It costs at least as much as Deep.'

const defaultRiskPaths = /(?:^|[/._-])(?:auth|authentication|authorization|permissions?|tenancy|migrations?|schema|payments?)(?:[/._-]|$)/i

/**
 * Regex bullets in the project's optional "Risk paths" section. A bullet that
 * doesn't compile is skipped and reported with its line, so a typo can't stop
 * every review in the checkout.
 */
export function riskPathRules(notes: string): { patterns: RegExp[]; errors: string[] } {
  return pathRules(notes, 'Risk paths')
}

export const riskPatterns = (notes: string): RegExp[] => riskPathRules(notes).patterns

/**
 * Route a change to a level: a risk path or 16+ locations to Deep, up to 3
 * locations in at most one workspace unit and no shared paths to Lite.
 * Everything else goes to Standard. Ultra is never automatic.
 * `risk` is true when the automatic choice was Deep because of a risk path.
 * A mechanical rename counts as one location, and its reason names it (#76):
 * `places` and `paths` then come from mechanicalChanges.
 */
export function chooseDepth(places: number, paths: string[], patterns: RegExp[], override?: ReviewLevel, renames: RenameGroup[] = [], units: string[] = [], shared: SharedPath[] = []) {
  const risk = paths.find((path) => defaultRiskPaths.test(path) || patterns.some((pattern) => pattern.test(path)))
  const level: ReviewLevel = risk || places >= 16 ? 'deep' : places <= 3 && units.length <= 1 && !shared.length ? 'lite' : 'standard'
  const locations = renames.some((group) => !group.boundary) ? renameReason(places, renames) : `${places} separate diff locations`
  const moreUnits = units.length > 4 ? `, and ${units.length - 4} more` : ''
  const unitReason = units.length > 1
    ? ` across ${units.length} workspace units (${units.slice(0, 4).map((unit) => JSON.stringify(unit)).join(', ')}${moreUnits})`
    : ''
  const first = shared[0]
  const dependentCount = first?.dependents.length ?? 0
  const callers = dependentCount ? ` (declared as a dependency by ${dependentCount} workspace unit${dependentCount === 1 ? '' : 's'})` : ''
  const sharedReason = first ? `; shared path ${JSON.stringify(first.path)}${callers}${shared.length > 1 ? ` and ${shared.length - 1} more` : ''}` : ''
  const reason = risk ? `risk path ${risk}` : locations + unitReason + sharedReason
  return override
    ? { level: override, reason: `--${override} override (automatic: ${level}, ${reason})`, risk: false }
    : { level, reason, risk: risk !== undefined }
}

/** `foo → bar` for a group: its first two substitutions, then how many more. */
export function renameLabel(group: RenameGroup): string {
  const shown = group.substitutions.slice(0, 2).map(({ from, to }) => `\`${from} → ${to}\``).join(', ')
  const more = group.substitutions.length - 2
  return more > 0 ? `${shown} and ${more} more` : shown
}

/**
 * Routing's reason when renames collapsed: "mechanical rename `foo → bar` in
 * 186 places; 2 other locations". Several renames list the first two.
 */
export function renameReason(places: number, renames: RenameGroup[]): string {
  const collapsed = renames.filter((group) => !group.boundary)
  const shown = collapsed.slice(0, 2).map((group) => `${renameLabel(group)} in ${group.hunks} places`).join(', ')
  const more = collapsed.length > 2 ? ` and ${collapsed.length - 2} more` : ''
  const other = places - collapsed.length
  return `mechanical rename${collapsed.length > 1 ? 's' : ''} ${shown}${more}; ${other ? `${other} other location${other === 1 ? '' : 's'}` : 'no other locations'}`
}

/** Deep and Ultra share their workflow until #62 adds Ultra's own stages. */
export const deepWorkflow = (level: string) => level === 'deep' || level === 'ultra'

/**
 * Standard's output budget (#86): short evidence and fix text, and a length
 * target for the report that check-report warns past. Deep has none.
 */
export const STANDARD_OUTPUT = { evidenceSentences: 2, fixSentences: 1, reportLines: 50 } as const

/**
 * The most cases a Standard plan lists, past the skill's "normally 8–20"
 * (#91). Single-session Standard plans had 9–11. A plan session of its own
 * wrote 16–17 on Codex, and audit and the report followed it: 5–7 Should fix
 * where earlier runs found 0–1.
 */
export const STANDARD_PLAN_CASES = 10

/** What the subagent layout depends on besides the level. */
export interface LayoutContext {
  /** The reviewer's `subagents` setting. Off forces every stage inline. */
  subagents: boolean
  host?: 'claude' | 'codex' | null
  headless?: boolean
}

/** Why headless Codex runs explain and nearby inline (#86). */
export const HEADLESS_CODEX_INLINE = 'headless codex exec cannot spawn agents: multi_agent is deprecated and multi_agent_v2 is off'

/**
 * Where explain and nearby run, one layout per level (#86): Lite is one pass,
 * Standard runs both inline in the coordinator's session, with explain before
 * plan, and Deep and Ultra give them subagents whatever the diff's size. The
 * `subagents` setting and headless Codex force them inline, with a reason.
 */
export function explanationLayout(level: StoredLevel, { subagents, host, headless }: LayoutContext): { inline: boolean; reason?: string } {
  if (level === 'lite' || level === 'quick') return { inline: true, reason: `${levelName(level)} is one pass` }
  if (level === 'standard') return { inline: true, reason: 'Standard runs explain inline, before plan' }
  if (!subagents) return { inline: true, reason: 'subagents are off in settings' }
  if (headless && host === 'codex') return { inline: true, reason: HEADLESS_CODEX_INLINE }
  return { inline: false }
}

/**
 * The layout runs recorded before #86 used, for estimates that compare with
 * them: Deep and Ultra inline up to 64 KB of diff, Standard in a subagent.
 */
export function inlineExplanationBefore86(level: StoredLevel, diffBytes: number): boolean {
  return level === 'quick' || level === 'lite' || (deepWorkflow(level) && diffBytes <= 64 * 1024)
}

export interface InputEstimate {
  inputTokens: number
  samples: number
}

export interface UsageSample {
  level: StoredLevel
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

export const levelName = (level: StoredLevel) => level[0].toUpperCase() + level.slice(1)

export const formatBytes = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`)

/** "a big PR (300 KB of diff, 4× the usual size here)", or `null` when the diff isn't big. */
export function sizeNote(diffBytes: number, history: UsageSample[]): string | null {
  const sizes = history.map((sample) => sample.diffBytes)
  if (!sizes.length) return diffBytes >= BIG_DIFF_BYTES ? `a big PR (${formatBytes(diffBytes)} of diff)` : null
  const times = diffBytes / Math.max(median(sizes), 1)
  return times >= 2 ? `a big PR (${formatBytes(diffBytes)} of diff, ${Math.round(times)}× the usual size here)` : null
}

/** How a review's input compares with past reviews at the same level: "1.8× your usual Deep review here". */
export function compareToUsual(inputTokens: number, level: StoredLevel, history: UsageSample[]): { times: number; text: string } | null {
  const same = history.filter((sample) => sample.level === level).map((sample) => sample.inputTokens)
  if (!same.length) return null
  const times = inputTokens / median(same)
  const what = `your usual ${levelName(level)} review here`
  return { times, text: times >= 0.8 && times <= 1.25 ? `about ${what}` : `${times.toFixed(1)}× ${what}` }
}

/** Typical input for a review at each level, used for its fixed part and when nothing here compares. */
const BASELINE: Record<StoredLevel, number> = { lite: 50_000, quick: 150_000, standard: 650_000, deep: 1_500_000, ultra: 1_800_000 }

/**
 * How much a past review's input scales to a diff of `diffBytes`: its fixed
 * part stays, the rest grows with the diff. A ratio, so stage and token
 * category breakdowns scale the same way as the total.
 */
export function scaleFactor(level: StoredLevel, sampleInput: number, sampleDiffBytes: number, diffBytes: number): number {
  if (sampleInput <= 0) return 1
  // Planning, setup and validation have a cost even when the patch is small.
  const fixed = Math.min(BASELINE[level], sampleInput)
  return (fixed + (sampleInput - fixed) * (diffBytes + 16_384) / (sampleDiffBytes + 16_384)) / sampleInput
}

/**
 * Ultra always asks. Other levels ask for a review twice the usual cost or,
 * with nothing to compare, a big diff.
 */
export function confirmation(inputTokens: number, level: StoredLevel, diffBytes: number, history: UsageSample[]) {
  const usual = compareToUsual(inputTokens, level, history)
  const size = sizeNote(diffBytes, history)
  if (level === 'ultra') return { usual: usual?.text ?? null, size, confirm: true, why: 'Ultra always requires confirmation' }
  const confirm = usual ? usual.times >= 2 : diffBytes >= BIG_DIFF_BYTES
  const why = !confirm ? null : usual ? `${usual.text}${size ? `, because it's ${size}` : ''}` : `${size}, with no past ${levelName(level)} review here to compare`
  return { usual: usual?.text ?? null, size, confirm, why }
}

/** The whole-review model: past total input at this level, scaled by diff size. */
export function estimateInput(level: StoredLevel, diffBytes: number, history: UsageSample[]) {
  const comparable = history.filter((sample) => sample.level === level)
    .map((sample) => sample.inputTokens * scaleFactor(level, sample.inputTokens, sample.diffBytes, diffBytes))
    .sort((a, b) => a - b)
  const predicted = comparable.length ? comparable[Math.floor(comparable.length / 2)] : BASELINE[level] + 12 * diffBytes
  const inputTokens = Math.ceil(predicted / 1_000) * 1_000
  return { inputTokens, samples: comparable.length, ...confirmation(inputTokens, level, diffBytes, history) }
}
