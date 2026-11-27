/**
 * `reviewkit doctor`: is this machine and this repository ready for a review?
 *
 * Checks what a first review trips over, in the order it would trip: Node,
 * git and the repository, the GitHub origin, gh and its login, an agent CLI
 * for headless reviews, the user's settings, the repository's `.reviewkit/`
 * files, a test runner the revert check can run, and runs left unfinished
 * that `reviewkit cleanup` would settle (#153). Each problem says what to do
 * next. Exit 1 when anything fails; warnings and notes exit 0.
 *
 * The checks are pure over a Probe, so tests give them a fake machine.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Args } from './args'
import { validateShape } from './check-config'
import { CONFIG_PATH, PROJECT_NOTES_PATH } from './config'
import { dbPath, normaliseRemote } from './repo'
import { runnerInScript, RUNNER_LABEL } from './runners'
import { loadSettings, settingsPath, unfinishedDays } from './settings'
import { describeSettled, sweepRuns } from './settle'
import { openRepoDb } from './state'

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'note'

export interface Check {
  name: string
  status: CheckStatus
  detail: string
  /** What to do about it, for warn and fail. */
  fix?: string
}

/** What the checks may ask of the machine. */
export interface Probe {
  nodeVersion: string
  cwd: string
  /** Run a program; `ok` is false when it is missing, fails or times out. */
  run(file: string, args: string[], cwd?: string): { ok: boolean; out: string }
  exists(path: string): boolean
  read(path: string): string
  settings(): { path: string; exists: boolean; error?: string }
  /**
   * The repository's runs a cleanup would settle (settle.ts), one line each,
   * as `cleanup --dry-run` prints them. Absent: not checked. Throws when the
   * state database can't be read.
   */
  unsettled?(root: string): string[]
}

const MIN_NODE: [number, number] = [22, 13]

export function diagnose(p: Probe): Check[] {
  const checks: Check[] = []
  const add = (c: Check) => checks.push(c)

  const [major, minor] = p.nodeVersion.replace(/^v/, '').split('.').map(Number)
  add(major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])
    ? { name: 'node', status: 'ok', detail: `Node ${p.nodeVersion}` }
    : { name: 'node', status: 'fail', detail: `Node ${p.nodeVersion} is too old`, fix: 'install Node 22.13 or newer; ReviewKit keeps its records in node:sqlite' })

  const git = p.run('git', ['--version'])
  if (!git.ok) {
    add({ name: 'git', status: 'fail', detail: 'git is not on PATH', fix: 'install git' })
  } else {
    const top = p.run('git', ['rev-parse', '--show-toplevel'], p.cwd)
    add(top.ok
      ? { name: 'git', status: 'ok', detail: `${git.out.replace(/^git version /, 'git ')}, in ${top.out}` }
      : { name: 'git', status: 'warn', detail: `${git.out.replace(/^git version /, 'git ')}, but not inside a repository`, fix: 'run doctor, and reviews, from inside the repository you want to review' })
    if (top.ok) {
      const origin = p.run('git', ['remote', 'get-url', 'origin'], top.out)
      add(origin.ok
        ? { name: 'origin', status: 'ok', detail: normaliseRemote(origin.out) }
        : { name: 'origin', status: 'warn', detail: 'no origin remote', fix: 'add the GitHub repository as origin; PR, commit and range reviews link to it. Uncommitted reviews still work' })
      repoChecks(p, top.out, add)
      runsCheck(p, top.out, add)
    }
  }

  const gh = p.run('gh', ['--version'])
  if (!gh.ok) add({ name: 'gh', status: 'fail', detail: 'the gh CLI is not on PATH', fix: 'install it from https://cli.github.com, then run `gh auth login`' })
  else {
    const auth = p.run('gh', ['auth', 'status'])
    const version = gh.out.split('\n')[0].replace(/^gh version (\S+).*$/, 'gh $1')
    add(auth.ok
      ? { name: 'gh', status: 'ok', detail: `${version}, logged in` }
      : { name: 'gh', status: 'fail', detail: `${version}, not logged in`, fix: 'run `gh auth login`' })
  }

  const agents = (['claude', 'codex'] as const).filter((a) => p.run(a, ['--version']).ok)
  add(agents.length
    ? { name: 'agents', status: 'ok', detail: `${agents.join(' and ')} on PATH` }
    : { name: 'agents', status: 'note', detail: 'neither claude nor codex is on PATH', fix: 'only `review --headless` and `watch` need one; in a session, the plugin is enough' })

  const s = p.settings()
  add(s.error
    ? { name: 'settings', status: 'fail', detail: s.error, fix: `fix or remove ${s.path}, then run \`reviewkit settings init\`` }
    : s.exists
      ? { name: 'settings', status: 'ok', detail: s.path }
      : { name: 'settings', status: 'note', detail: 'not created yet; defaults apply', fix: 'run `reviewkit settings init`, or start a review: the first one creates them' })

  return checks
}

/** The repository's own setup: `.reviewkit/` and a test runner for the revert check. */
function repoChecks(p: Probe, root: string, add: (c: Check) => void): void {
  const configFile = join(root, CONFIG_PATH)
  const hasNotes = p.exists(join(root, PROJECT_NOTES_PATH))
  if (p.exists(configFile)) {
    let errors: string[]
    try {
      errors = validateShape(JSON.parse(p.read(configFile)))
    } catch (e) {
      errors = [`not valid JSON: ${(e as Error).message}`]
    }
    add(errors.length
      ? { name: 'project', status: 'fail', detail: `${CONFIG_PATH}: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ''}`, fix: 'run `reviewkit check config` for every problem' }
      : { name: 'project', status: 'ok', detail: `${CONFIG_PATH}${hasNotes ? ` and ${PROJECT_NOTES_PATH}` : ''}` })
  } else {
    add(hasNotes
      ? { name: 'project', status: 'ok', detail: PROJECT_NOTES_PATH }
      : { name: 'project', status: 'note', detail: 'no .reviewkit/ files; reviews use the defaults', fix: 'optional: `/review init` drafts notes and config so reviews know this project' })
  }

  const pkgFile = join(root, 'package.json')
  if (!p.exists(pkgFile)) {
    add({ name: 'tests', status: 'warn', detail: 'no package.json: the revert check runs JavaScript and TypeScript tests only', fix: 'reviews still plan, explain and audit; a runner that writes JUnit XML can be set in config.json `revert.runners`' })
    return
  }
  let script: unknown
  try {
    script = JSON.parse(p.read(pkgFile))?.scripts?.test
  } catch {
    add({ name: 'tests', status: 'warn', detail: 'package.json is not valid JSON', fix: 'fix it so the revert check can find the test runner' })
    return
  }
  const found = typeof script === 'string' ? runnerInScript(script) : undefined
  add(found
    ? { name: 'tests', status: 'ok', detail: `${RUNNER_LABEL[found.runner]}, from the test script` }
    : { name: 'tests', status: 'note', detail: typeof script === 'string' ? 'the test script names no runner ReviewKit knows' : 'no test script in package.json', fix: 'the revert check falls back to runner configs and dependencies; set config.json `revert.runners` if it picks wrong' })
}

/** Runs that would stay active for good: delivered and never finished, or waiting or idle past the cutoff. */
function runsCheck(p: Probe, root: string, add: (c: Check) => void): void {
  if (!p.unsettled) return
  let lines: string[]
  try {
    lines = p.unsettled(root)
  } catch (e) {
    add({ name: 'runs', status: 'warn', detail: `unfinished runs can't be checked: ${(e as Error).message.split('\n')[0]}`, fix: 'run `reviewkit status` for the full error' })
    return
  }
  add(lines.length
    ? { name: 'runs', status: 'warn', detail: `${lines.length} unfinished run${lines.length === 1 ? '' : 's'} to settle: ${lines.map((line) => line.replace(/^run /, '')).join('; ')}`, fix: 'run `reviewkit cleanup` to settle them (`--dry-run` lists them)' }
    : { name: 'runs', status: 'ok', detail: 'no run left unfinished' })
}

const GLYPH: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗', note: '·' }
const COLOUR: Record<CheckStatus, number> = { ok: 32, warn: 33, fail: 31, note: 2 }

export function render(checks: Check[], colour = false): string {
  const paint = (status: CheckStatus, text: string) => (colour ? `\x1b[${COLOUR[status]}m${text}\x1b[0m` : text)
  const width = Math.max(...checks.map((c) => c.name.length))
  const lines = checks.flatMap((c) => [
    `  ${paint(c.status, GLYPH[c.status])} ${c.name.padEnd(width)}  ${c.detail}`,
    ...(c.fix && c.status !== 'ok' ? [`    ${' '.repeat(width)}  ${paint('note', `→ ${c.fix}`)}`] : []),
  ])
  const fails = checks.filter((c) => c.status === 'fail').length
  const warns = checks.filter((c) => c.status === 'warn').length
  const summary = fails
    ? paint('fail', `${fails} problem${fails > 1 ? 's' : ''} to fix before a review`)
    : warns
      ? paint('warn', `Ready, with ${warns} warning${warns > 1 ? 's' : ''}. Run /review <N> in Claude Code or $review <N> in Codex`)
      : paint('ok', 'Ready. Run /review <N> in Claude Code or $review <N> in Codex')
  return [...lines, '', summary].join('\n')
}

export function systemProbe(env: NodeJS.ProcessEnv = process.env): Probe {
  return {
    nodeVersion: process.version,
    cwd: process.cwd(),
    run(file, args, cwd) {
      try {
        const out = execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, env: { ...env, GH_PROMPT_DISABLED: '1' } })
        return { ok: true, out: out.trim() }
      } catch {
        return { ok: false, out: '' }
      }
    },
    exists: existsSync,
    read: (path) => readFileSync(path, 'utf8'),
    unsettled(root) {
      // Doctor creates nothing: without a state database there is no run to settle.
      if (!existsSync(dbPath(env))) return []
      const { db, repo } = openRepoDb(root)
      try {
        let days: number | undefined
        try { days = unfinishedDays(loadSettings(env)) } catch { /* the settings check reports it */ }
        return sweepRuns(db, repo, { dryRun: true, days }).map((item) => describeSettled(item, true))
      } finally { db.close() }
    },
    settings() {
      const path = settingsPath(env)
      if (!existsSync(path)) return { path, exists: false }
      try {
        loadSettings(env)
        return { path, exists: true }
      } catch (e) {
        return { path, exists: true, error: (e as Error).message }
      }
    },
  }
}

export function main({ values }: Args): void {
  const checks = diagnose(systemProbe())
  if (values.json) console.log(JSON.stringify({ ready: !checks.some((c) => c.status === 'fail'), checks }, null, 2))
  else console.log(render(checks, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR))
  if (checks.some((c) => c.status === 'fail')) process.exitCode = 1
}
