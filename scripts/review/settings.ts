#!/usr/bin/env tsx
/**
 * The reviewer's own choices about which optional stages a review runs.
 *
 *   reviewkit settings          # print the settings in force here, as JSON
 *
 * Personal, not per project: they live in the user's config dir
 * (`$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else
 * `~/.config/reviewkit`), written through the settings command or manual installer. What a project *supports*
 * (its paths and signals in `.reviewkit/config.json`, how to run its app in
 * `.reviewkit/project.md`) stays in the project;
 * no key lives in both files, so there is nothing to override.
 *
 * Plan, explain, audit and the report always run: the report needs the
 * explanation, and the audit needs the plan.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { usageError, type Args } from './args'
import { projectRunsApp } from './config'
import { LEVELS, type ReviewLevel } from './depth'
import { levelTraits, profileOf } from './profiles'
import { tryRepoRoot } from './run-context'
import { launched, type Run } from './run-records'
import { kindOf } from './target'
import { independent, knownModel } from './verification'
import { HEADLESS_CODEX_SECOND_EXPLAIN, HEADLESS_NO_PR_CODE, NO_RUNNING_THE_APP, SECOND_EXPLAIN_MODELS, SETTINGS_OFF } from './skip-reasons'

export type Host = 'claude' | 'codex'
export type ModelRole = 'explain' | 'explainDeep' | 'nearby' | 'verify' | 'verifyUltra'
export type Models = Record<Host, Record<ModelRole, string>>

export interface Retention {
  perPr?: number
  days?: number
  /**
   * Days an unfinished interactive run may wait (for its estimate, or for you
   * at closeout) or sit idle before it is settled: finished with what it left
   * undone if its report was delivered, else abandoned as stale (#153).
   * Unset: DEFAULT_UNFINISHED_DAYS.
   */
  unfinishedDays?: number
}

/** How long an unfinished interactive run may wait or sit idle before a sweep settles it, unless `retention.unfinishedDays` says otherwise (#153). */
export const DEFAULT_UNFINISHED_DAYS = 7

/** How many reviews ReviewKit may run at once on one host on a plan before the TUI asks first, unless `planReviews` says otherwise (#161). */
export const DEFAULT_PLAN_REVIEWS = 3

/** The plan path's limit per host (`planReviews`). */
export const planReviews = (settings: Pick<UserSettings, 'planReviews'>): number => settings.planReviews ?? DEFAULT_PLAN_REVIEWS

/** The cutoff for unfinished runs, in days (Retention `unfinishedDays`). */
export const unfinishedDays = (settings: Pick<UserSettings, 'retention'>): number => settings.retention.unfinishedDays ?? DEFAULT_UNFINISHED_DAYS

export type BudgetLevel = ReviewLevel

/** Bounds on optional investigation. Stage specs carry them; stage skills follow them. */
export interface InvestigationLimits {
  /** Non-test files plan and explain (at Standard also audit and report) may open beyond the diff and listed callers. */
  additionalFiles: number
  /** Nearby leads investigated at the merge base; at Standard also the follow-up leads plan, explain and audit trace. */
  leads: number
  /** Cases execute probes on the local app. */
  probes: number
  /** Checks the hand-off prepares. */
  checks: number
}

/**
 * One level's overrides of the shared limits, under `budget.limits.<level>`.
 * `null` marks a default override the reviewer cleared.
 */
export type LevelLimits = Partial<Record<keyof (InvestigationLimits & ContextLimits), number | null>>

export interface Budget {
  /**
   * Soft input-token budget per review level, checked at stage boundaries.
   * Unset or `null`: no token budget. `null` keeps a cleared default cleared once saved.
   */
  tokens: Partial<Record<BudgetLevel, number | null>>
  /** Limits for every level, then `limits.<level>` overrides for one level. `limitsFor` resolves them. */
  limits: InvestigationLimits & Partial<ContextLimits> & Partial<Record<BudgetLevel, LevelLimits | null>>
  /** What a headless review does once its token budget is spent. Interactive reviews ask the reviewer. */
  headless: 'skip-optional' | 'continue'
}

export interface ContextLimits {
  intentChars: number
  signalsChars: number
  callersChars: number
  callerCandidates: number
  /** comments.md's review threads and comments, for the report and the verifier (#74). */
  commentsChars: number
}

export const DEFAULT_CONTEXT_LIMITS: ContextLimits = {
  intentChars: 12_000, signalsChars: 16_000, callersChars: 8_000, callerCandidates: 40, commentsChars: 12_000,
}

export const HEADLESS_BUDGET_POLICIES = ['skip-optional', 'continue'] as const

export interface UserSettings {
  retention: Retention
  budget: Budget
  models: Models
  /** Allow model-specific subagents for explain, nearby and finding verification. */
  subagents: boolean
  /** Show the opt-in verdict on automatically routed Lite PRs. */
  liteFastApproval: boolean
  /**
   * How many reviews ReviewKit may run at once on one host while it bills
   * your plan, before the TUI asks you first (#161). It never refuses, and an
   * API key has no limit. Unset: DEFAULT_PLAN_REVIEWS.
   */
  planReviews?: number
  /**
   * Absolute path of a rates file (the `compare --rates` format). Set, `run start`
   * adds a labelled API-equivalent amount to its estimate. Unset: tokens only.
   */
  rates?: string
  stages: {
    nearby: boolean
    verifyFindings: boolean
    revertCheck: boolean
    /** Diff-scoped mutation testing for Ultra runs with the revert check enabled. */
    mutation: boolean
    secondExplain: boolean
    higherLimits: boolean
    fullCallChains: boolean
    mediumRiskVariants: boolean
    strongVerifier: boolean
    securityLens: boolean
    dataLens: boolean
    migrationsLens: boolean
    /** Only take effect in projects whose notes say how to run the app. */
    execute: boolean
    handoff: boolean
  }
}

/** The limit keys `budget.limits` and each `budget.limits.<level>` accept. */
const LIMIT_KEYS = ['additionalFiles', 'leads', 'probes', 'checks', 'intentChars', 'signalsChars', 'callersChars', 'callerCandidates', 'commentsChars'] as const

/**
 * Lite is one pass in the host agent, so it gets a token budget and a smaller
 * reading allowance by default. Standard reads three files past the diff and
 * follows one lead, so Claude and Codex do alike amounts of work (#86). The
 * other levels have no token budget unless the reviewer sets one.
 */
export const DEFAULT_SETTINGS: UserSettings = {
  retention: {},
  budget: {
    tokens: { lite: 200_000 },
    limits: { additionalFiles: 5, leads: 2, probes: 6, checks: 8, ...DEFAULT_CONTEXT_LIMITS, lite: { additionalFiles: 2 }, standard: { additionalFiles: 3, leads: 1 } },
    headless: 'skip-optional',
  },
  subagents: true,
  liteFastApproval: false,
  models: {
    claude: { explain: 'sonnet', explainDeep: 'opus', nearby: 'haiku', verify: 'haiku', verifyUltra: 'sonnet' },
    codex: { explain: 'gpt-6-luna', explainDeep: 'gpt-6.1-sol', nearby: 'gpt-6-luna', verify: 'gpt-6-luna', verifyUltra: 'gpt-6.2-sol' },
  },
  stages: { nearby: true, verifyFindings: true, revertCheck: true, mutation: false, secondExplain: false, higherLimits: false, fullCallChains: false, mediumRiskVariants: false, strongVerifier: false, securityLens: false, dataLens: false, migrationsLens: false, execute: true, handoff: true },
}

/** The limits a review at `level` follows: the shared limits with that level's overrides applied, raised when the level offers higher limits and they're on. */
export function limitsFor(budget: Budget, level: string, higherLimits = false): InvestigationLimits & Partial<ContextLimits> {
  const resolved: Record<string, number> = {}
  for (const key of LIMIT_KEYS) if (typeof budget.limits[key] === 'number') resolved[key] = budget.limits[key]!
  if (levelTraits(level).additions && higherLimits) {
    for (const key of ['additionalFiles', 'leads', 'probes'] as const) resolved[key] = Math.max(resolved[key], DEFAULT_SETTINGS.budget.limits[key] * 2)
  }
  const own = (LEVELS as readonly string[]).includes(level) ? budget.limits[level as BudgetLevel] : undefined
  for (const [key, value] of Object.entries(own ?? {})) if (typeof value === 'number') resolved[key] = value
  return resolved as unknown as InvestigationLimits & Partial<ContextLimits>
}

export function verificationModels(settings: { models: Record<Host, Pick<UserSettings['models'][Host], 'verify' | 'nearby' | 'explain' | 'explainDeep'>> }, host: Host): string[] {
  const { verify, nearby, explain, explainDeep } = settings.models[host]
  return [...new Set([verify, nearby, explain, explainDeep])].filter(knownModel)
}

/**
 * Whether a run verifies its findings. Settled at run start, like the
 * verifier models ({@link runVerificationModels}), so a settings edit
 * mid-review changes neither. Runs started before run settings were saved
 * fall back to the current settings.
 */
export function runVerifyStage(run: Pick<Run, 'config'>, current: () => UserSettings = loadSettings): EffectiveStage {
  const pinned = run.config ?? current()
  return verifySetting(pinned.stages.verifyFindings, pinned.subagents)
}

/** The models that may verify a run's findings on `host`, as {@link runVerifyStage} settles them. */
export function runVerificationModels(run: Pick<Run, 'config'>, host: Host, current: () => UserSettings = loadSettings): string[] {
  return verificationModels(run.config ?? current(), host)
}

function verifySetting(on: boolean, subagents: boolean): EffectiveStage {
  return !on ? { run: false, reason: SETTINGS_OFF } : subagents ? { run: true } : { run: false, reason: 'subagents are off' }
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REVIEWKIT_CONFIG_DIR) return env.REVIEWKIT_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'reviewkit')
}

export const settingsPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'settings.json')

export type SettingsPatch = {
  retention?: { [Key in keyof Retention]: number | null }
  budget?: { tokens?: Partial<Record<BudgetLevel | 'quick', number | null>>; limits?: Partial<Budget['limits']> & { quick?: LevelLimits }; headless?: Budget['headless'] }
  subagents?: boolean; liteFastApproval?: boolean; planReviews?: number | null; rates?: string | null; stages?: Partial<UserSettings['stages']>; models?: Partial<Record<Host, Partial<Record<ModelRole, string>>>> }

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** Existing files may contain stale fields. Explicit patches validate each requested change. */
export function mergeSettings(partial: unknown, strict = true): UserSettings {
  if (!isObject(partial)) throw new Error('settings must be an object')
  const settings = structuredClone(DEFAULT_SETTINGS)
  if (typeof partial.subagents === 'boolean') settings.subagents = partial.subagents
  else if (strict && partial.subagents !== undefined) throw new Error('subagents must be a boolean')

  if (typeof partial.liteFastApproval === 'boolean') settings.liteFastApproval = partial.liteFastApproval
  else if (strict && partial.liteFastApproval !== undefined) throw new Error('liteFastApproval must be a boolean')

  if (typeof partial.planReviews === 'number' && Number.isSafeInteger(partial.planReviews) && partial.planReviews >= 1) settings.planReviews = partial.planReviews
  else if (strict && partial.planReviews !== undefined && partial.planReviews !== null) throw new Error('planReviews must be a whole number, at least 1, or null')

  if (typeof partial.rates === 'string' && isAbsolute(partial.rates)) settings.rates = partial.rates
  else if (strict && partial.rates !== undefined && partial.rates !== null) throw new Error('rates must be an absolute path to a rates file, or null')

  if (isObject(partial.retention)) {
    for (const [key, value] of Object.entries(partial.retention)) {
      if (key === 'perPr' || key === 'days' || key === 'unfinishedDays') {
        if (value === null) continue
        // An unfinished run gets at least a day: 0 would settle a review while its session is still at work.
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= (key === 'unfinishedDays' ? 1 : 0)) {
          settings.retention[key] = value
          continue
        }
      }
      if (strict) throw new Error(`invalid retention setting: ${key}`)
    }
  } else if (strict && partial.retention !== undefined) throw new Error('retention must be an object')

  if (isObject(partial.budget)) mergeBudget(settings.budget, partial.budget, strict)
  else if (strict && partial.budget !== undefined) throw new Error('budget must be an object')

  if (isObject(partial.stages)) {
    for (const [key, value] of Object.entries(partial.stages)) {
      if (Object.hasOwn(settings.stages, key) && typeof value === 'boolean') {
        settings.stages[key as keyof UserSettings['stages']] = value
      } else if (strict) throw new Error(`invalid stage setting: ${key}`)
    }
  } else if (strict && partial.stages !== undefined) throw new Error('stages must be an object')

  if (isObject(partial.models)) {
    for (const [host, roles] of Object.entries(partial.models)) {
      if (host !== 'claude' && host !== 'codex' || !isObject(roles)) {
        if (strict) throw new Error(`invalid model host: ${host}`)
        continue
      }
      for (const [role, model] of Object.entries(roles)) {
        if (Object.hasOwn(settings.models[host], role) && typeof model === 'string' && model.trim() &&
            ((role !== 'verify' && role !== 'verifyUltra') || knownModel(model))) {
          settings.models[host][role as ModelRole] = model
        } else if (strict) throw new Error(`invalid model: ${host}.${role}`)
      }
    }
  } else if (strict && partial.models !== undefined) throw new Error('models must be an object')
  return settings
}

const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isLevel = (key: string): key is BudgetLevel => (LEVELS as readonly string[]).includes(key)
const limitCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/**
 * `quick` keys from before Lite load as `lite`. When a file names both, `lite`
 * wins, so the order of keys never matters.
 */
function withQuickAsLite(value: Record<string, unknown>): [string, unknown][] {
  const entries = Object.entries(value)
  return Object.hasOwn(value, 'lite') ? entries.filter(([key]) => key !== 'quick')
    : entries.map(([key, v]) => [key === 'quick' ? 'lite' : key, v])
}

/**
 * Settings load over the defaults, so clearing a default by deleting it would
 * bring the default back on the next load. A cleared default stays as `null`;
 * anything else is deleted.
 */
function clear(target: object, key: string, defaults: object | null | undefined): void {
  if (defaults && Object.hasOwn(defaults, key)) (target as Record<string, unknown>)[key] = null
  else delete (target as Record<string, unknown>)[key]
}

function mergeBudget(budget: Budget, partial: Record<string, unknown>, strict: boolean): void {
  const defaults = DEFAULT_SETTINGS.budget
  for (const [key, value] of Object.entries(partial)) {
    if (key === 'headless' && HEADLESS_BUDGET_POLICIES.includes(value as Budget['headless'])) {
      budget.headless = value as Budget['headless']
    } else if (key === 'tokens' && isObject(value)) {
      for (const [level, tokens] of withQuickAsLite(value)) {
        if (!isLevel(level)) {
          if (strict) throw new Error(`invalid budget level: ${level}`)
        } else if (tokens === null) clear(budget.tokens, level, defaults.tokens)
        else if (positive(tokens)) budget.tokens[level] = tokens
        else if (strict) throw new Error(`budget.tokens.${level} must be a positive integer or null`)
      }
    } else if (key === 'limits' && isObject(value)) {
      for (const [limit, count] of withQuickAsLite(value)) {
        // Zero is a valid limit: no optional investigation of that kind.
        if ((LIMIT_KEYS as readonly string[]).includes(limit) && limitCount(count)) {
          budget.limits[limit as (typeof LIMIT_KEYS)[number]] = count
          // A shared limit the reviewer sets beats Standard's built-in default for it (#86),
          // so limits set before Standard had its own keep applying there. Lite's stays.
          const standard = budget.limits.standard
          const builtIn = DEFAULT_SETTINGS.budget.limits.standard?.[limit as keyof LevelLimits]
          if (standard && builtIn !== undefined && standard[limit as keyof LevelLimits] === builtIn) {
            const { [limit as keyof LevelLimits]: _, ...rest } = standard
            budget.limits.standard = rest
          }
        } else if (isLevel(limit) && (count === null || isObject(count))) {
          if (count === null) {
            clear(budget.limits, limit, defaults.limits)
            continue
          }
          const own: LevelLimits = { ...budget.limits[limit] }
          for (const [name, n] of Object.entries(count)) {
            if (!(LIMIT_KEYS as readonly string[]).includes(name)) {
              if (strict) throw new Error(`invalid budget limit: ${limit}.${name}`)
            } else if (n === null) clear(own, name, defaults.limits[limit])
            else if (limitCount(n)) own[name as keyof LevelLimits] = n
            else if (strict) throw new Error(`budget.limits.${limit}.${name} must be a non-negative integer or null`)
          }
          budget.limits[limit] = own
        } else if (strict) throw new Error(`invalid budget limit: ${limit}`)
      }
    } else if (strict) throw new Error(`invalid budget setting: ${key}`)
  }
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): UserSettings {
  const file = settingsPath(env)
  if (!existsSync(file)) return DEFAULT_SETTINGS
  const contents = readFileSync(file, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`)
  }
  if (!isObject(parsed)) throw new Error(`${file}: settings must be a JSON object`)
  return mergeSettings(parsed, false)
}

/** Publish a complete file in one step, preserving the first writer during setup. */
function saveSettings(file: string, settings: UserSettings, replace: boolean): boolean {
  const target = replace ? realpathSync(file) : file
  const mode = replace ? statSync(target).mode & 0o777 : 0o600
  mkdirSync(dirname(target), { recursive: true })
  const temp = mkdtempSync(join(dirname(target), '.settings-'))
  const draft = join(temp, 'settings.json')
  try {
    writeFileSync(draft, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 })
    chmodSync(draft, mode)
    if (replace) renameSync(draft, target)
    else linkSync(draft, target)
    return true
  } catch (error) {
    if (!replace && (error as NodeJS.ErrnoException).code === 'EEXIST' && existsSync(file)) return false
    throw error
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/** With no supplied choices, only initialize. Manual setup can also apply selected settings. */
export function setupSettings(
  env: NodeJS.ProcessEnv = process.env,
  { settings, dryRun = false }: { settings?: UserSettings; dryRun?: boolean } = {},
): 'created' | 'updated' | 'unchanged' {
  const file = settingsPath(env)
  if (!existsSync(file)) {
    if (dryRun || saveSettings(file, settings ?? DEFAULT_SETTINGS, false)) return 'created'
  }
  const current = loadSettings(env)
  if (!settings || isDeepStrictEqual(current, settings)) return 'unchanged'
  if (!dryRun) saveSettings(file, settings, true)
  return 'updated'
}

export function setup({ positionals }: Args): void {
  if (positionals.length) usageError('usage: reviewkit settings init')
  try {
    setupSettings()
  } catch (error) {
    console.error(`ReviewKit could not initialize ${settingsPath()}: ${(error as Error).message}`)
    process.exitCode = 1
  }
}

export interface EffectiveStage {
  run: boolean
  /** Why it doesn't run, for the report's header. */
  reason?: string
}


function mutationSetting(stages: { mutation?: boolean; revertCheck?: boolean } | undefined): EffectiveStage {
  if (!stages?.mutation) return { run: false, reason: SETTINGS_OFF }
  if (!stages.revertCheck) return { run: false, reason: 'requires the revert check' }
  return { run: true }
}

/** Mutation runs only on an eligible run at a level with Ultra's additions, using the settings saved at its start. */
export function mutationStage(run: Pick<Run, 'level' | 'mode' | 'target' | 'config'>): EffectiveStage {
  if (!profileOf(run).additions) return { run: false, reason: 'only Ultra runs mutation checks' }
  if (run.mode === 'headless') return { run: false, reason: HEADLESS_NO_PR_CODE }
  if (kindOf(run.target) === 'uncommitted') return { run: false, reason: 'uncommitted work has no commit of its own to revert' }
  return mutationSetting(run.config?.stages)
}

/** The extra explanation needs a pinned primary and a distinct alternate model. */
export function secondExplainStage(run: Pick<Run, 'level' | 'mode' | 'config'>, host = run.config?.host): EffectiveStage {
  const config = run.config
  if (!profileOf(run).additions || !config?.stages.secondExplain) return { run: false }
  if (!config.subagents) return { run: false, reason: 'subagents are off in settings' }
  if (launched(run) && host === 'codex') return { run: false, reason: HEADLESS_CODEX_SECOND_EXPLAIN }
  if (host) {
    const { explain, explainDeep } = config.models[host]
    if (!knownModel(explain) || !knownModel(explainDeep) || !independent(explain, { sourceModels: [explainDeep] })) {
      return { run: false, reason: SECOND_EXPLAIN_MODELS }
    }
  }
  return { run: true }
}

/** The stronger verifier is pinned in the run and requires a model-specific worker. */
export function ultraVerification(run: Pick<Run, 'level' | 'mode' | 'config'>, host: Host): { model: string } | undefined {
  const config = run.config
  if (!profileOf(run).additions || !config?.stages.strongVerifier || !config.stages.verifyFindings || !config.subagents ||
      (config.host && config.host !== host) || (launched(run) && host === 'codex')) return undefined
  const model = config.models[host]?.verifyUltra
  return knownModel(model) ? { model } : undefined
}

/** What a review in this repository runs: the user's choices, limited by what the project supports. */
export function effectiveStages(settings: UserSettings, projectRunsApp: boolean): Record<keyof UserSettings['stages'], EffectiveStage> & { subagents: boolean } {
  const off = SETTINGS_OFF
  const appOnly = (on: boolean): EffectiveStage =>
    !projectRunsApp ? { run: false, reason: NO_RUNNING_THE_APP } : on ? { run: true } : { run: false, reason: off }
  return {
    subagents: settings.subagents,
    nearby: settings.stages.nearby ? { run: true } : { run: false, reason: off },
    verifyFindings: verifySetting(settings.stages.verifyFindings, settings.subagents),
    revertCheck: settings.stages.revertCheck ? { run: true } : { run: false, reason: off },
    mutation: mutationSetting(settings.stages),
    secondExplain: !settings.stages.secondExplain ? { run: false, reason: off }
      : settings.subagents ? { run: true } : { run: false, reason: 'subagents are off' },
    higherLimits: settings.stages.higherLimits ? { run: true } : { run: false, reason: off },
    fullCallChains: settings.stages.fullCallChains ? { run: true } : { run: false, reason: off },
    mediumRiskVariants: settings.stages.mediumRiskVariants ? { run: true } : { run: false, reason: off },
    strongVerifier: settings.stages.strongVerifier ? { run: true } : { run: false, reason: off },
    securityLens: settings.stages.securityLens ? { run: true } : { run: false, reason: off },
    dataLens: settings.stages.dataLens ? { run: true } : { run: false, reason: off },
    migrationsLens: settings.stages.migrationsLens ? { run: true } : { run: false, reason: off },
    execute: appOnly(settings.stages.execute),
    handoff: settings.stages.handoff ? { run: true } : { run: false, reason: off },
  }
}

/** A patch's `quick` key is a request about Lite. */
function asLite<T extends Record<string, unknown>>(value: T | undefined): Record<string, unknown> | undefined {
  return value && Object.fromEntries(withQuickAsLite(value))
}

/** A patch to one level's limits changes only the limits it names. */
function mergeLimits(current: Budget['limits'], patch: Record<string, unknown> | undefined): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!isLevel(key) || !isObject(value)) {
      merged[key] = value
      continue
    }
    // A cleared level starts from nothing: its default overrides stay cleared.
    const own = current[key] === null
      ? Object.fromEntries(Object.keys(DEFAULT_SETTINGS.budget.limits[key] ?? {}).map(name => [name, null]))
      : current[key]
    merged[key] = { ...own, ...value }
  }
  return merged
}

/** Print effective settings, or merge a validated JSON patch from stdin. */
/**
 * `reviewkit settings set --json`: check `patch`, merge it into the settings
 * file and save the result. Throws, changing nothing, when the patch is refused.
 * The TUI's settings screen saves through this too, so both refuse the same.
 */
export function applySettingsPatch(patch: SettingsPatch, env: NodeJS.ProcessEnv = process.env): 'created' | 'updated' | 'unchanged' {
  // Validate independently before merging: malformed nested objects must not be hidden by a spread.
  mergeSettings(patch)
  const current = loadSettings(env)
  const next = mergeSettings({ ...current, ...patch,
    retention: { ...current.retention, ...patch.retention },
    budget: {
      ...current.budget, ...patch.budget,
      tokens: { ...current.budget.tokens, ...asLite(patch.budget?.tokens) },
      limits: mergeLimits(current.budget.limits, asLite(patch.budget?.limits)),
    },
    stages: { ...current.stages, ...patch.stages },
    models: { claude: { ...current.models.claude, ...patch.models?.claude }, codex: { ...current.models.codex, ...patch.models?.codex } },
  })
  return setupSettings(env, { settings: next })
}

export function main({ positionals, values }: Args): void {
  if (positionals.join(' ') === 'init' && !values.json) return setup({ positionals: [], values })
  if (positionals.length) {
    if (positionals.join(' ') !== 'set' || !values.json) usageError('usage: reviewkit settings [init | set --json] (patch on stdin)')
    applySettingsPatch(JSON.parse(readFileSync(0, 'utf8')) as SettingsPatch)
  } else if (values.json) usageError('usage: reviewkit settings [init | set --json]')
  console.log(JSON.stringify(settingsInForce(), null, 2))
}

/**
 * What `reviewkit settings` prints: the settings file, then what a review in
 * the current repository runs, each optional stage with why it's off. Reads only;
 * throws when the settings file can't be read. `root` is the repository, null
 * outside one. The TUI's settings screen shows the same.
 */
export function settingsInForce(env: NodeJS.ProcessEnv = process.env, root: string | null = currentRoot()) {
  const settings = loadSettings(env)
  return { settingsFile: settingsPath(env), ...(settings.rates && { rates: settings.rates }), models: settings.models, retention: settings.retention, budget: settings.budget, ...effectiveStages(settings, root ? projectRunsApp(root) : false) }
}

export type SettingsInForce = ReturnType<typeof settingsInForce>

/** The repository a command runs in, or null outside one. */
function currentRoot(): string | null {
  return tryRepoRoot() ?? null
}

