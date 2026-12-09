import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acknowledgePrCode, prCodeAcknowledged, prCodeConsentPath } from '../../../scripts/review/pr-code-consent'
import { dataDir } from '../../../scripts/review/repo'

let dir: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-consent-'))
  env = { HOME: dir }
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** A repository whose origin is `remote`. */
const repoAt = (name: string, remote: string) => {
  const root = join(dir, name)
  mkdirSync(root)
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: root })
  return root
}

it('allows one repository at a time, by its origin, and keeps the first time (#185)', () => {
  const tasks = repoAt('tasks', 'https://github.com/example/tasks.git')
  const clone = repoAt('clone', 'git@github.com:example/tasks.git')
  const other = repoAt('other', 'https://github.com/example/other.git')
  expect([prCodeAcknowledged(tasks, env), prCodeAcknowledged(other, env)]).toEqual([false, false])
  acknowledgePrCode(tasks, env)
  const first = readFileSync(prCodeConsentPath(env), 'utf8')
  acknowledgePrCode(clone, env)
  expect(readFileSync(prCodeConsentPath(env), 'utf8')).toBe(first)
  // Another checkout of the same repository shares it; another repository doesn't.
  expect([prCodeAcknowledged(tasks, env), prCodeAcknowledged(clone, env), prCodeAcknowledged(other, env)]).toEqual([true, true, false])
})

it('is kept in the config folder, outside the data folder an agent session may write (#185)', () => {
  const path = prCodeConsentPath(env)
  expect(path).toBe(join(dir, '.config', 'reviewkit', 'pr-code.json'))
  expect(relative(dataDir(env), path).startsWith('..')).toBe(true)
})

it('reads a missing or broken file as not allowed', () => {
  const tasks = repoAt('tasks', 'https://github.com/example/tasks.git')
  expect(prCodeAcknowledged(tasks, env)).toBe(false)
  mkdirSync(join(dir, '.config', 'reviewkit'), { recursive: true })
  execFileSync('sh', ['-c', `printf 'not json' > "${prCodeConsentPath(env)}"`])
  expect(prCodeAcknowledged(tasks, env)).toBe(false)
  acknowledgePrCode(tasks, env)
  expect(prCodeAcknowledged(tasks, env)).toBe(true)
})
