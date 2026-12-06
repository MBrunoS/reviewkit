import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configDir, DEFAULT_PLAN_REVIEWS, DEFAULT_SETTINGS, effectiveStages, limitsFor, loadSettings, mergeSettings, planReviews, runVerificationModels, runVerifyStage, setupSettings } from '../../../scripts/review/settings'
import type { RunConfig } from '../../../scripts/review/run-records'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'reviewkit-settings-'))
  dirs.push(d)
  return d
}

it('offers hand-off preparation without app notes while keeping execute gated', () => {
  expect(effectiveStages(DEFAULT_SETTINGS, false).handoff).toEqual({ run: true })
  expect(effectiveStages(DEFAULT_SETTINGS, false).execute.run).toBe(false)
  const off = { ...DEFAULT_SETTINGS, stages: { ...DEFAULT_SETTINGS.stages, handoff: false } }
  expect(effectiveStages(off, false).handoff.run).toBe(false)
})

describe('configDir', () => {
  it('prefers REVIEWKIT_CONFIG_DIR, then XDG_CONFIG_HOME', () => {
    expect(configDir({ REVIEWKIT_CONFIG_DIR: '/a', XDG_CONFIG_HOME: '/b' })).toBe('/a')
    expect(configDir({ XDG_CONFIG_HOME: '/b' })).toBe('/b/reviewkit')
  })
})

describe('loadSettings', () => {
  it('loads defaults with mutation disabled when there is no file', () => {
    const settings = loadSettings({ REVIEWKIT_CONFIG_DIR: tmp() })
    expect(settings).toEqual(DEFAULT_SETTINGS)
    expect(settings.stages.mutation).toBe(false)
  })

  it('merges a partial file over the defaults', () => {
    const d = tmp()
    writeFileSync(join(d, 'settings.json'), JSON.stringify({ subagents: false, stages: { nearby: false } }))
    const s = loadSettings({ REVIEWKIT_CONFIG_DIR: d })
    expect(s.subagents).toBe(false)
    expect(s.stages).toEqual({ ...DEFAULT_SETTINGS.stages, nearby: false })
  })

  it('names the file when it is broken', () => {
    const d = tmp()
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'settings.json'), '{')
    expect(() => loadSettings({ REVIEWKIT_CONFIG_DIR: d })).toThrow(/settings\.json is not valid JSON/)
  })
})

it('creates private settings and preserves the access mode on update', () => {
  const dir = tmp()
  const env = { REVIEWKIT_CONFIG_DIR: dir }
  const file = join(dir, 'settings.json')

  expect(setupSettings(env)).toBe('created')
  expect(statSync(file).mode & 0o777).toBe(0o600)

  chmodSync(file, 0o664)
  expect(setupSettings(env, { settings: { ...DEFAULT_SETTINGS, subagents: false } })).toBe('updated')
  expect(loadSettings(env).subagents).toBe(false)
  expect(statSync(file).mode & 0o777).toBe(0o664)
})

describe('effectiveStages', () => {
  it('runs app stages only in projects whose notes say how to run the app, and says why not', () => {
    const e = effectiveStages(DEFAULT_SETTINGS, false)
    expect(e.execute.run).toBe(false)
    expect(e.execute.reason).toMatch(/Running the app/)
    expect(e.nearby).toEqual({ run: true })
    expect(effectiveStages(DEFAULT_SETTINGS, true).handoff).toEqual({ run: true })
  })

  it('requires the revert check when mutation is enabled', () => {
    const settings = mergeSettings({ stages: { mutation: true, revertCheck: false } })
    expect(effectiveStages(settings, true).mutation).toEqual({ run: false, reason: 'requires the revert check' })
    expect(effectiveStages(mergeSettings({ stages: { mutation: true } }), false).mutation).toEqual({ run: true })
  })

  it('reports the reviewer turning a stage off', () => {
    const e = effectiveStages({ ...DEFAULT_SETTINGS, stages: { ...DEFAULT_SETTINGS.stages, revertCheck: false, execute: false } }, true)
    expect(e.revertCheck.reason).toMatch(/your reviewkit settings/)
    expect(e.execute.reason).toMatch(/your reviewkit settings/)
  })
})

describe('planReviews (#161)', () => {
  it('defaults to 3 reviews at once on a plan, takes a whole number from 1, and null resets it', () => {
    expect(DEFAULT_PLAN_REVIEWS).toBe(3)
    expect(planReviews(DEFAULT_SETTINGS)).toBe(3)
    expect(planReviews(mergeSettings({ planReviews: 5 }))).toBe(5)
    expect(planReviews(mergeSettings({ planReviews: null }))).toBe(3)
    for (const bad of [0, -1, 2.5, '4']) expect(() => mergeSettings({ planReviews: bad })).toThrow(/planReviews must be a whole number, at least 1/)
    // A stale file keeps the default.
    expect(planReviews(mergeSettings({ planReviews: 0 }, false))).toBe(3)
  })
})

describe('budget settings', () => {
  it('budgets only Lite by default, keeps the limits the skills used to hard-code, and bounds Standard tighter', () => {
    expect(DEFAULT_SETTINGS.budget).toEqual({
      tokens: { lite: 200_000 },
      limits: { additionalFiles: 5, leads: 2, probes: 6, checks: 8, intentChars: 12_000, signalsChars: 16_000, callersChars: 8_000, callerCandidates: 40, commentsChars: 12_000, lite: { additionalFiles: 2 }, standard: { additionalFiles: 3, leads: 1 } },
      headless: 'skip-optional',
    })
  })

  it('resolves per-level limits over the shared ones', () => {
    const s = mergeSettings({ budget: { limits: { leads: 3, deep: { leads: 5 }, ultra: { leads: 8, probes: 10 } } } })
    expect(limitsFor(s.budget, 'deep')).toMatchObject({ leads: 5, probes: 6, additionalFiles: 5 })
    expect(limitsFor(s.budget, 'ultra')).toMatchObject({ leads: 8, probes: 10 })
    // A shared limit the reviewer set beats Standard's built-in default for it (#86); Standard's own setting beats both; Lite's default stays.
    expect(limitsFor(s.budget, 'standard')).toMatchObject({ leads: 3, additionalFiles: 3, probes: 6 })
    expect(limitsFor(mergeSettings({ budget: { limits: { leads: 3, standard: { leads: null } } } }).budget, 'standard')).toMatchObject({ leads: 3, additionalFiles: 3 })
    expect(limitsFor(mergeSettings({ budget: { limits: { additionalFiles: 8, standard: { additionalFiles: 4 } } } }).budget, 'standard')).toMatchObject({ additionalFiles: 4, leads: 1 })
    expect(limitsFor(mergeSettings({ budget: { limits: { additionalFiles: 8 } } }).budget, 'lite')).toMatchObject({ additionalFiles: 2 })
    expect(limitsFor(mergeSettings({}).budget, 'standard')).toMatchObject({ additionalFiles: 3, leads: 1 })
    expect(limitsFor(mergeSettings({ budget: { limits: { standard: null } } }).budget, 'standard')).toMatchObject({ leads: 2, additionalFiles: 5 })
    expect(limitsFor(s.budget, 'lite')).toMatchObject({ additionalFiles: 2 })
    // A run from before Lite has no level of its own here: the shared limits apply.
    expect(limitsFor(s.budget, 'quick')).toMatchObject({ additionalFiles: 5 })
    expect(limitsFor(s.budget, 'deep')).not.toHaveProperty('deep')
    expect(() => mergeSettings({ budget: { limits: { deep: { files: 1 } } } })).toThrow(/deep\.files/)
    expect(() => mergeSettings({ budget: { limits: { deep: { leads: -1 } } } })).toThrow()
    // A cleared default stays as null, so the next load doesn't bring it back.
    expect(mergeSettings({ budget: { limits: { lite: null } } }).budget.limits.lite).toBeNull()
    expect(limitsFor(mergeSettings({ budget: { limits: { lite: null } } }).budget, 'lite')).toMatchObject({ additionalFiles: 5 })
    expect(mergeSettings({ budget: { limits: { deep: { leads: 4 } } } }).budget.limits.deep).toEqual({ leads: 4 })
    expect(mergeSettings({ budget: { limits: { deep: null } } }).budget.limits).not.toHaveProperty('deep')
  })

  it('loads a settings file written before Lite: quick budgets become Lite budgets', () => {
    const s = mergeSettings({ budget: { tokens: { quick: 300_000, standard: 900_000 }, limits: { quick: { leads: 1 } } } }, false)
    expect(s.budget.tokens).toEqual({ lite: 300_000, standard: 900_000 })
    expect(s.budget.limits.lite).toEqual({ additionalFiles: 2, leads: 1 })
    expect(mergeSettings({ budget: { tokens: { quick: 300_000, lite: 100_000 } } }).budget.tokens).toEqual({ lite: 100_000 })
    expect(mergeSettings({ budget: { tokens: { ultra: 5_000_000 } } }).budget.tokens).toEqual({ lite: 200_000, ultra: 5_000_000 })
  })

  it('merges per-level token budgets and limits, and clears a budget with null', () => {
    const s = mergeSettings({ budget: { tokens: { deep: 2_000_000, lite: null }, limits: { leads: 0 }, headless: 'continue' } })
    expect(s.budget).toEqual({ tokens: { lite: null, deep: 2_000_000 }, limits: { ...DEFAULT_SETTINGS.budget.limits, leads: 0, standard: { additionalFiles: 3 } }, headless: 'continue' })
    expect(mergeSettings({ budget: { tokens: { deep: null } } }).budget.tokens).toEqual({ lite: 200_000 })
  })

  it('keeps cleared Lite defaults cleared after a save and reload', () => {
    const env = { REVIEWKIT_CONFIG_DIR: tmp() }
    const cleared = mergeSettings({ budget: { tokens: { lite: null }, limits: { lite: { additionalFiles: null } } } })
    expect(setupSettings(env, { settings: cleared })).toBe('created')
    const loaded = loadSettings(env)
    expect(loaded.budget.tokens.lite).toBeNull()
    expect(loaded.budget.limits.lite).toEqual({ additionalFiles: null })
    expect(limitsFor(loaded.budget, 'lite')).toMatchObject({ additionalFiles: 5 })

    setupSettings(env, { settings: mergeSettings({ budget: { limits: { lite: null } } }) })
    expect(loadSettings(env).budget.limits.lite).toBeNull()
  })

  it('rejects malformed budgets in a patch, and ignores them in a stale file', () => {
    for (const budget of [[], { tokens: { deep: 0 } }, { tokens: { huge: 1 } }, { limits: { leads: -1 } }, { limits: { files: 3 } }, { headless: 'wait' }, { cap: 1 }]) {
      expect(() => mergeSettings({ budget }), JSON.stringify(budget)).toThrow()
    }
    expect(mergeSettings({ budget: { tokens: { deep: 'lots' }, headless: 'wait' } }, false).budget).toEqual(DEFAULT_SETTINGS.budget)
  })
})

describe('a run\'s verification settings', () => {
  const saved = { schema: 1, version: '0.0.0', host: null, diffBytes: 1, subagents: true, stages: DEFAULT_SETTINGS.stages, models: DEFAULT_SETTINGS.models } as RunConfig
  const current = () => mergeSettings({ subagents: false, models: { codex: { verify: 'gpt-6.2-sol' } } })

  it('follows the settings saved at run start, never the current ones', () => {
    expect(runVerifyStage({ config: saved }, current)).toEqual({ run: true })
    expect(runVerificationModels({ config: saved }, 'codex', current)).toEqual(['gpt-6-luna', 'gpt-6.1-sol'])
    expect(runVerifyStage({ config: { ...saved, stages: { ...saved.stages, verifyFindings: false } } }, current)).toMatchObject({ run: false })
  })

  it('falls back to the current settings for a run started before they were saved', () => {
    expect(runVerifyStage({}, current)).toEqual({ run: false, reason: 'subagents are off' })
    expect(runVerificationModels({}, 'codex', current)).toEqual(['gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.1-sol'])
  })
})
