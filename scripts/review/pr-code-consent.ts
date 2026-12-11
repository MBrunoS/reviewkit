/**
 * Whether a person allowed reviews ReviewKit runs (`run drive`) to run a
 * repository's PR code: its install scripts and tests, on their machine,
 * outside any sandbox (#185). Asked once per repository; state, not a setting.
 *
 * It lives in the config folder (`pr-code.json` beside settings.json), not in
 * the state database: an agent session ReviewKit launches can write the
 * database's folder (Codex's `--add-dir`) and its workspace, and a
 * prompt-injected session must not be able to allow PR code itself. Neither
 * session can write the config folder, except the execute session, which runs
 * the PR's app with a free shell (#185). The repository is named by `repoKey`,
 * read from its git config, which no session can write either; a run's rows
 * in the database can be rewritten, so they don't name it.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoKey } from './repo'
import { configDir } from './settings'

export const prCodeConsentPath = (env: NodeJS.ProcessEnv = process.env): string => join(configDir(env), 'pr-code.json')

function allowed(env: NodeJS.ProcessEnv): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(prCodeConsentPath(env), 'utf8')) as { allowed?: unknown }
    return parsed.allowed && typeof parsed.allowed === 'object' ? parsed.allowed as Record<string, string> : {}
  } catch {
    return {}
  }
}

/** Whether the repository at `root` was allowed (acknowledgePrCode). */
export function prCodeAcknowledged(root: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof allowed(env)[repoKey(root)] === 'string'
}

/** Record that a person allowed it, keeping the first time. Only a yes is recorded: a no asks again next time. */
export function acknowledgePrCode(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const key = repoKey(root)
  const current = allowed(env)
  if (typeof current[key] === 'string') return
  const path = prCodeConsentPath(env)
  mkdirSync(configDir(env), { recursive: true })
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, JSON.stringify({ allowed: { ...current, [key]: new Date().toISOString() } }, null, 2) + '\n')
  renameSync(temporary, path)
}
