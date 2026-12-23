// Shared set-up for the cli-*.test.ts files, which drive the built CLI bundle.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findingsOf } from '../../../scripts/review/findings'
import { repoKey } from '../../../scripts/review/repo'
import { ensureRepo, openDb, type Db } from '../../../scripts/review/db'
import { getRun } from '../../../scripts/review/run-records'
import { holdRun } from './record'
import { startRun, type StartRun } from '../../../scripts/review/run-lifecycle'

// Runs the committed bundle, not the sources: in one bundle every module shares
// import.meta.url, so a command that ran on import would leak into the others.
export const clone = join(__dirname, '..', '..', '..')
export const bundle = join(clone, 'dist', 'reviewkit.mjs')

// A throwaway repository, state database and temp dir, so nothing touches this
// checkout's .git, nor worktrees in the shared temp dir (a revert check runs
// this suite from one of those).
export let repo: string
export let tmp: string
export let env: NodeJS.ProcessEnv

// Call once at the top of each CLI test file, so each test gets its own repository.
export function useCliRepo() {
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'reviewkit-cli-'))
    execFileSync('git', ['init', '--quiet', repo])
    tmp = join(repo, 'tmp')
    mkdirSync(tmp)
    env = { ...process.env, TMPDIR: tmp, REVIEWKIT_STATE_DB: join(repo, 'state.db'), REVIEWKIT_CONFIG_DIR: join(repo, 'config'),
      CLAUDE_CONFIG_DIR: join(repo, 'claude'), CODEX_HOME: join(repo, 'codex') }
    // Where an action came from reads the host's variables (actions.ts): run as a person's shell, whatever runs the tests.
    for (const name of ['CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID', 'REVIEWKIT_ORIGIN', 'REVIEWKIT_SESSION', 'REVIEWKIT_HEADLESS_RUN']) delete env[name]
  })
  afterEach(() => rmSync(repo, { recursive: true, force: true }))
}

export const invoke = (args: string[], input?: string) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { encoding: 'utf8', cwd: repo, env, input })

export const run = (...args: string[]) => invoke(args)

export const finding = {
  category: 'Should fix',
  risk: 'M',
  path: 'src/task.ts',
  startLine: 12,
  endLine: 12,
  quote: 'return save(task)',
  rule: 'Retry safety',
  evidence: 'Check whether a retry can create a second task.',
}
export const addFinding = (id: string, data: unknown = finding) =>
  invoke(['finding', 'add', id, '--json'], JSON.stringify(data))

/** The test's database, and this repository's row in it, as the CLI resolves it. */
export const openState = () => {
  const db = openDb(env.REVIEWKIT_STATE_DB!)
  return { db, repoId: ensureRepo(db, repoKey(repo)) }
}
/** A run's findings by its id; none once the run is gone. */
export const findingsFor = (db: Db, repoId: number, id: string) => {
  const run = getRun(db, repoId, id)
  return run ? findingsOf(db, run.key) : []
}

export const seed = ({ coordinatorSession, ...over }: Partial<StartRun> & { coordinatorSession?: string } = {}) => {
  const { db, repoId } = openState()
  try {
    const result = startRun(db, { repo: repoId, pr: 7, root: repo, base: 'b', mergeBase: 'b', head: 'h', level: 'standard', incremental: false, previous: null, skip: {}, ...over })
    if (!('started' in result)) throw new Error('expected a new run')
    mkdirSync(join(repo, result.started.workspace), { recursive: true })
    if (coordinatorSession) holdRun(db, result.started.key, coordinatorSession)
    return coordinatorSession ? getRun(db, repoId, result.started.id)! : result.started
  } finally {
    db.close()
  }
}
export const write = (id: string, file: string, text = 'x') => writeFileSync(join(repo, '.review', 'pr-7', 'runs', id.split('-')[1], file), text)

export const step = (...args: string[]) => {
  const result = run(...args)
  expect(result.status, `${args.join(' ')}: ${result.stderr}`).toBe(0)
}
export const taskCommit = (line: number) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, finding.path), '\n'.repeat(line - 1) + '  return  save(task)\n')
  git('add', 'src')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Save task')
  return git('rev-parse', 'HEAD')
}
export const sourceLink = (head: string, line: number, origin = 'https://github.com') =>
  `${origin}/example/tasks/blob/${head}/src/task.ts#L${line}`
export const summary = (href: string, line: number) =>
  `- Save a task.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Save | [src/task.ts:${line}](${href}) | Save the task |\n`
export const details = { what: 'Retry a save.', reason: 'A second task could appear.', fix: 'Verify duplicate submissions.' }
export const intent = (id: string, origin = 'https://github.com') =>
  write(id, 'intent.md', `# PR #7: Save task\n${origin}/example/tasks/pull/7 — by @test\n`)

export const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
export const commit = (message: string) => {
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', message)
  return git('rev-parse', 'HEAD')
}
export const artifact = (id: string, file: string) =>
  readFileSync(join(repo, '.review', 'pr-7', 'runs', id.split('-')[1], file), 'utf8')

export function mockPr(gh = 'cat pr.json') {
  git('branch', 'base')
  git('remote', 'add', 'origin', '.')
  mkdirSync(join(repo, 'tools'))
  writeFileSync(join(repo, 'tools', 'gh'), `#!/bin/sh\n${gh}\n`, { mode: 0o755 })
  env.PATH = `${join(repo, 'tools')}:${env.PATH}`
  return (head: string, body: string, closingIssuesReferences: { number: number; url: string }[] = []) => {
    git('update-ref', 'refs/pull/7/head', head)
    writeFileSync(join(repo, 'pr.json'), JSON.stringify({
      number: 7, url: 'https://github.com/example/tasks/pull/7', title: 'Save task',
      body, baseRefName: 'base', headRefName: 'task', headRefOid: head,
      author: { login: 'test' }, closingIssuesReferences,
    }))
  }
}
