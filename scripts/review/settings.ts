#!/usr/bin/env tsx
/**
 * The reviewer's own choices about which optional stages a review runs.
 *
 *   reviewkit settings          # print the settings in force here, as JSON
 *
 * Personal, not per project: they live in the user's config dir
 * (`$REVIEWKIT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/reviewkit`, else
 * `~/.config/reviewkit`), written by the installer. What a project *supports*
 * (its paths and signals in `.reviewkit/config.json`, how to run its app in
 * `.reviewkit/project.md`) stays in the project;
 * no key lives in both files, so there is nothing to override.
 *
 * Plan, explain, audit and the report always run: the report needs the
 * explanation, and the audit needs the plan.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { projectRunsApp } from './config'

export interface UserSettings {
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
  stages: { nearby: true, revertCheck: true, execute: true, handoff: true },
}

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REVIEWKIT_CONFIG_DIR) return env.REVIEWKIT_CONFIG_DIR
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'reviewkit')
}

export const settingsPath = (env: NodeJS.ProcessEnv = process.env) => join(configDir(env), 'settings.json')

export function mergeSettings(partial: { subagents?: boolean; stages?: Partial<UserSettings['stages']> }): UserSettings {
  return {
    subagents: partial.subagents ?? DEFAULT_SETTINGS.subagents,
    stages: { ...DEFAULT_SETTINGS.stages, ...partial.stages },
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let root: string | undefined
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    root = undefined
  }
  console.log(JSON.stringify({ settingsFile: settingsPath(), ...effectiveStages(loadSettings(), root ? projectRunsApp(root) : false) }, null, 2))
}
