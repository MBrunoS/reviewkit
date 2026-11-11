import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { configDir, DEFAULT_SETTINGS, effectiveStages, loadSettings, setupSettings } from '../../../scripts/review/settings'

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
