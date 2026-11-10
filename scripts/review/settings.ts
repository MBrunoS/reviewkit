#!/usr/bin/env tsx
/**
 * The reviewer's own choices about which optional stages a review runs.
 *
 *   reviewkit settings          # print the settings in force here, as JSON
 *
 * Personal, not per project: they live in the user's config dir
 * (`$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else
 * `~/.config/reviewkit`), written through the settings command or fallback installer. What a project *supports*
 * (its paths and signals in `.reviewkit/config.json`, how to run its app in
 * `.reviewkit/project.md`) stays in the project;
 * no key lives in both files, so there is nothing to override.
 *
 * Plan, explain, audit and the report always run: the report needs the
 * explanation, and the audit needs the plan.
 */
import { existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { usageError, type Args } from './args'
import { projectRunsApp } from './config'

export type Host = 'claude' | 'codex'
export type ModelRole = 'explain' | 'explainDeep' | 'nearby'
export type Models = Record<Host, Record<ModelRole, string>>

export interface UserSettings {
  models: Models
  /** Run explain and nearby in background subagents (false: inline, in the main session). */
  subagents: boolean
  stages: {
    nearby: boolean
    revertCheck: boolean
    /** Only take effect in projects whose notes say how to run the app. */
    execute: boolean
    handoff: boolean
  }
}

export const DEFAULT_SETTINGS: UserSettings = {
  subagents: true,
  models: {
    claude: { explain: 'sonnet', explainDeep: 'opus', nearby: 'haiku' },
    codex: { explain: 'gpt-6-luna', explainDeep: 'gpt-6.1-sol', nearby: 'gpt-6-luna' },
  },
  stages: { nearby: true, revertCheck: true, execute: true, handoff: true },
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REVIEWKIT_CONFIG_DIR) return env.REVIEWKIT_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'reviewkit')
}

export const settingsPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'settings.json')

export type SettingsPatch = { subagents?: boolean; stages?: Partial<UserSettings['stages']>; models?: Partial<Record<Host, Partial<Record<ModelRole, string>>>> }

/** Validate updates as well as hand edits before they influence stage routing. */
export function mergeSettings(partial: SettingsPatch): UserSettings {
  const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  if (!object(partial)) throw new Error('settings must be an object')
  if (partial.subagents !== undefined && typeof partial.subagents !== 'boolean') throw new Error('subagents must be a boolean')
  if (partial.stages !== undefined) {
    if (!object(partial.stages)) throw new Error('stages must be an object')
    for (const [key, val] of Object.entries(partial.stages)) {
      if (!Object.hasOwn(DEFAULT_SETTINGS.stages, key) || typeof val !== 'boolean') throw new Error(`invalid stage setting: ${key}`)
    }
  }
  if (partial.models !== undefined) {
    if (!object(partial.models)) throw new Error('models must be an object')
    for (const [host, roles] of Object.entries(partial.models)) {
      if (!Object.hasOwn(DEFAULT_SETTINGS.models, host) || !object(roles)) throw new Error(`invalid model host: ${host}`)
      for (const [role, model] of Object.entries(roles)) {
        if (!Object.hasOwn(DEFAULT_SETTINGS.models.claude, role) || typeof model !== 'string' || !model.trim()) throw new Error(`invalid model: ${host}.${role}`)
      }
    }
  }
  return {
    subagents: partial.subagents ?? DEFAULT_SETTINGS.subagents,
    stages: { ...DEFAULT_SETTINGS.stages, ...partial.stages },
    models: {
      claude: { ...DEFAULT_SETTINGS.models.claude, ...partial.models?.claude },
      codex: { ...DEFAULT_SETTINGS.models.codex, ...partial.models?.codex },
    },
  }
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env): UserSettings {
  const file = settingsPath(env)
  if (!existsSync(file)) return DEFAULT_SETTINGS
  try {
    return mergeSettings(JSON.parse(readFileSync(file, 'utf8')))
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${(e as Error).message}`)
  }
}

export interface EffectiveStage {
  run: boolean
  /** Why it doesn't run, for the report's header. */
  reason?: string
}

/** What a review in this repository runs: the user's choices, limited by what the project supports. */
export function effectiveStages(settings: UserSettings, projectRunsApp: boolean): Record<keyof UserSettings['stages'], EffectiveStage> & { subagents: boolean } {
  const off = 'turned off in your reviewkit settings'
  const appOnly = (on: boolean): EffectiveStage =>
    !projectRunsApp ? { run: false, reason: 'no "Running the app" section in .reviewkit/project.md' } : on ? { run: true } : { run: false, reason: off }
  return {
    subagents: settings.subagents,
    nearby: settings.stages.nearby ? { run: true } : { run: false, reason: off },
    revertCheck: settings.stages.revertCheck ? { run: true } : { run: false, reason: off },
    execute: appOnly(settings.stages.execute),
    handoff: appOnly(settings.stages.handoff),
  }
}

/** Print effective settings, or merge a validated JSON patch from stdin. */
export function main({ positionals, values }: Args): void {
  if (positionals.length) {
    if (positionals.join(' ') !== 'set' || !values.json) usageError('usage: reviewkit settings [set --json] (patch on stdin)')
    const patch = JSON.parse(readFileSync(0, 'utf8')) as SettingsPatch
    // Validate independently before merging: malformed nested objects must not be hidden by a spread.
    mergeSettings(patch)
    const current = loadSettings()
    const next = mergeSettings({ ...current, ...patch,
      stages: { ...current.stages, ...patch.stages },
      models: { claude: { ...current.models.claude, ...patch.models?.claude }, codex: { ...current.models.codex, ...patch.models?.codex } },
    })
    mkdirSync(configDir(), { recursive: true })
    writeFileSync(settingsPath(), JSON.stringify(next, null, 2) + '\n')
  } else if (values.json) usageError('usage: reviewkit settings [set --json]')
  let root: string | undefined
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    root = undefined
  }
  const settings = loadSettings()
  console.log(JSON.stringify({ settingsFile: settingsPath(), models: settings.models, ...effectiveStages(settings, root ? projectRunsApp(root) : false) }, null, 2))
}

