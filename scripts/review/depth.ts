import type { RenameGroup } from './mechanical'
import type { SharedPath } from './shared-paths'
import { pathRules } from './path-rules'
import { REGION_CAP, type ChangeSignals } from './routing-signals'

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

/**
 * Built-in risk paths. The word `schema` inside a longer file name isn't one
 * (#120): a client form schema (`vehicle-form-schema.ts`) or a JSON schema
 * file (`review.schema.json`) routes on its size. Database, ORM and API
 * contract schemas match. A project widens these under `## Risk paths`.
 */
export const DEFAULT_RISK_PATHS: readonly RegExp[] = [
  /(?:^|[/._-])(?:auth|authentication|authorization|permissions?|tenancy|migrations?|payments?)(?:[/._-]|$)/i,
  // ORM and migration tool directories, and Prisma schema files
  /(?:^|\/)(?:prisma|drizzle|alembic|flyway|liquibase)(?:\/|$)|\.prisma$/i,
  // Rails' db/schema.rb and structure.sql, and SQL files named or filed under schema: schema.sql, db-schema.sql, schema/user.sql
  /(?:^|\/)(?:schema\.rb|structure\.sql)$|(?:^|[/._-])schema(?:[._-][^/]*)?\.sql$|(?:^|\/)schema\/(?:[^/]+\/)*[^/]+\.sql$/i,
  // A schema under a db or database directory: src/db/schema.ts, packages/database/schema/users.ts
  /(?:^|\/)(?:db|database)\/(?:[^/]+\/)*?(?:[^/]*[._-])?schema(?:[/._-]|$)/i,
  // A code file named exactly schema, or in a schema directory: src/lib/schema.ts (Drizzle), models/schema.py, src/schema/index.ts
  /(?:^|\/)schema(?:\/(?:[^/]+\/)*[^/]+)?\.(?:[cm]?[jt]sx?|py|rb|go|rs|kt|java|cs|php|exs?)$/i,
  // API contracts: protobuf files; GraphQL schemas, not client queries (schema.graphql, user.schema.gql, schema/*.graphql, *.graphqls)
  /\.proto$|\.graphqls$|(?:^|[/.])schema(?:\/(?:[^/]+\/)*[^/]+)?\.(?:graphql|gql)$/i,
  // OpenAPI and Swagger spec files, not their UI assets or guides: openapi.yaml, api/openapi.schema.yaml, swagger/v1.json
  /(?:^|[/._-])(?:openapi|swagger)(?:[._-][^/]*)?\.(?:ya?ml|json)$|(?:^|\/)(?:openapi|swagger)\/(?:[^/]+\/)*[^/]+\.(?:ya?ml|json)$/i,
]

/**
 * Regex bullets in the project's optional "Risk paths" section. A bullet that
 * doesn't compile is skipped and reported with its line, so a typo can't stop
 * every review in the checkout.
 */
export function riskPathRules(notes: string): { patterns: RegExp[]; errors: string[] } {
  return pathRules(notes, 'Risk paths')
}

export const riskPatterns = (notes: string): RegExp[] => riskPathRules(notes).patterns

/** The first path a built-in or project risk pattern matches. */
export const riskPath = (paths: string[], patterns: RegExp[]): string | undefined =>
  paths.find((path) => DEFAULT_RISK_PATHS.some((pattern) => pattern.test(path)) || patterns.some((pattern) => pattern.test(path)))

/** At most this many changes, in at most one workspace unit and no shared path, route to Lite. */
export const LITE_CHANGES = 3
/**
 * And at most this many non-trivial changed lines: about 30 lines edited in
 * place, one screen of diff for Lite's single pass. More goes to Standard
 * however few places it's in, so a dense rewrite isn't reviewed in one pass.
 */
export const LITE_LINES = 60
/** At least this many changes, across files, route to Deep. With REGION_CAP that takes at least 4 files. */
export const DEEP_CHANGES = 16

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * The counts in words: "5 change regions in 2 files, 31 non-trivial lines".
 * A collapsed rename leads, and the counts after it are "other".
 */
export function signalsReason(signals: ChangeSignals, renames: RenameGroup[] = []): string {
  const cap = signals.capped ? ` (at most ${REGION_CAP} counted per file)` : ''
  const overLite = signals.regions + signals.renames <= LITE_CHANGES && signals.lines > LITE_LINES ? ` (more than ${LITE_LINES} for Lite)` : ''
  const counts = (other: string) =>
    `${plural(signals.regions, `${other}change region`)} in ${plural(signals.files, 'file')}${cap}, ${plural(signals.lines, 'non-trivial line')}${overLite}`
  if (!renames.some((group) => !group.boundary)) return counts('')
  return `${renameReason(renames)}; ${signals.files ? counts('other ') : 'no other changes'}`
}

/**
 * Route a change to a level (#120). A change is a change region or a
 * collapsed mechanical rename (#76), counted by changeSignals.
 *
 * - Deep: a risk path, or breadth: 16+ changes in more than one file or
 *   workspace unit, with at least one line that isn't blank or a comment.
 *   A high count in one file alone isn't breadth, and REGION_CAP keeps it low.
 * - Lite: up to 3 changes and 60 non-trivial lines, in at most one
 *   workspace unit and no shared path.
 * - Standard: everything else. Ultra is never automatic.
 *
 * `risk` is true when the automatic choice was Deep because of a risk path.
 * `paths` come from mechanicalChanges' riskPaths, so a file only a rename
 * touches isn't risk-checked. The reason names each signal routing used.
 */
export function chooseDepth(signals: ChangeSignals, paths: string[], patterns: RegExp[], override?: ReviewLevel, renames: RenameGroup[] = [], units: string[] = [], shared: SharedPath[] = []) {
  const risk = riskPath(paths, patterns)
  const changes = signals.regions + signals.renames
  const broad = changes >= DEEP_CHANGES && (signals.files > 1 || units.length > 1) && signals.lines > 0
  const level: ReviewLevel = risk || broad ? 'deep' : changes <= LITE_CHANGES && signals.lines <= LITE_LINES && units.length <= 1 && !shared.length ? 'lite' : 'standard'
  const moreUnits = units.length > 4 ? `, and ${units.length - 4} more` : ''
  const unitReason = units.length > 1
    ? ` across ${units.length} workspace units (${units.slice(0, 4).map((unit) => JSON.stringify(unit)).join(', ')}${moreUnits})`
    : ''
  const first = shared[0]
  const dependentCount = first?.dependents.length ?? 0
  const callers = dependentCount ? ` (declared as a dependency by ${dependentCount} workspace unit${dependentCount === 1 ? '' : 's'})` : ''
  const sharedReason = first ? `; shared path ${JSON.stringify(first.path)}${callers}${shared.length > 1 ? ` and ${shared.length - 1} more` : ''}` : ''
  const reason = `${risk ? `risk path ${risk}; ` : ''}${signalsReason(signals, renames)}${unitReason}${sharedReason}`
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
 * The collapsed renames in routing's reason: "mechanical rename `foo → bar`
 * in 186 places". Several renames list the first two.
 */
export function renameReason(renames: RenameGroup[]): string {
  const collapsed = renames.filter((group) => !group.boundary)
  const shown = collapsed.slice(0, 2).map((group) => `${renameLabel(group)} in ${group.hunks} places`).join(', ')
  const more = collapsed.length > 2 ? ` and ${collapsed.length - 2} more` : ''
  return `mechanical rename${collapsed.length > 1 ? 's' : ''} ${shown}${more}`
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
