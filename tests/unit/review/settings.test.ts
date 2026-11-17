import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configDir, DEFAULT_SETTINGS, effectiveStages, loadSettings, mergeSettings, setupSettings } from '../../../scripts/review/settings'

const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'reviewkit-settings-'))
  dirs.push(d)
  return d
}

describe('configDir', () => {
  it('prefers REVIEWKIT_CONFIG_DIR, then XDG_CONFIG_HOME', () => {
    expect(configDir({ REVIEWKIT_CONFIG_DIR: '/a', XDG_CONFIG_HOME: '/b' })).toBe('/a')
    expect(configDir({ XDG_CONFIG_HOME: '/b' })).toBe('/b/reviewkit')
  })
})

describe('loadSettings', () => {
  it('defaults to everything on when there is no file', () => {
    expect(loadSettings({ REVIEWKIT_CONFIG_DIR: tmp() })).toEqual(DEFAULT_SETTINGS)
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

  it('reports the reviewer turning a stage off', () => {
    const e = effectiveStages({ ...DEFAULT_SETTINGS, stages: { ...DEFAULT_SETTINGS.stages, revertCheck: false, execute: false } }, true)
    expect(e.revertCheck.reason).toMatch(/your reviewkit settings/)
    expect(e.execute.reason).toMatch(/your reviewkit settings/)
  })
})

describe('budget settings', () => {
  it('has no token budget by default, and keeps the limits the skills used to hard-code', () => {
    expect(DEFAULT_SETTINGS.budget).toEqual({ tokens: {}, limits: { additionalFiles: 5, leads: 2, probes: 6, checks: 8, intentChars: 12_000, signalsChars: 16_000, callersChars: 8_000, callerCandidates: 40 }, headless: 'skip-optional' })
  })

  it('merges per-level token budgets and limits, and clears a budget with null', () => {
    const s = mergeSettings({ budget: { tokens: { deep: 2_000_000, quick: null }, limits: { leads: 0 }, headless: 'continue' } })
    expect(s.budget).toEqual({ tokens: { deep: 2_000_000 }, limits: { ...DEFAULT_SETTINGS.budget.limits, leads: 0 }, headless: 'continue' })
  })

  it('rejects malformed budgets in a patch, and ignores them in a stale file', () => {
    for (const budget of [[], { tokens: { deep: 0 } }, { tokens: { huge: 1 } }, { limits: { leads: -1 } }, { limits: { files: 3 } }, { headless: 'wait' }, { cap: 1 }]) {
      expect(() => mergeSettings({ budget }), JSON.stringify(budget)).toThrow()
    }
    expect(mergeSettings({ budget: { tokens: { deep: 'lots' }, headless: 'wait' } }, false).budget).toEqual(DEFAULT_SETTINGS.budget)
  })
})
