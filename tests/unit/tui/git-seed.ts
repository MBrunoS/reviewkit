// Seeded git repositories for the New review popup's tests. Git runs without the machine's
// global or system config (no signing, hooks or default-branch settings leak in, which
// breaks CI otherwise), with fixed authors and dates, so SHAs are the same everywhere.
// A stand-in gh answers `pr view` from pr.json, so nothing reaches GitHub.
import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
} as const

const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `export const ${word}${i} = ${i}\n`).join('')

export interface Seeded {
  root: string
  /** The directory holding the stand-in gh, for PATH. */
  tools: string
  git: (...args: string[]) => string
  put: (path: string, text: string) => void
  commit: (message: string, files: Record<string, string>) => string
  /** Make PR 7 the branch's open PR, at `head`, based on main; `extra` overrides what gh says about it. */
  openPr: (head: string, extra?: Record<string, unknown>) => void
}

/**
 * A repository at `dir` with a GitHub origin and one commit on main
 * (src/task.ts, src/list.ts and a test), origin/main and origin/HEAD set as a
 * clone has them. Its .git/info/exclude keeps the tests' own files out of the work.
 */
export function seedGit(dir: string): Seeded {
  mkdirSync(dir, { recursive: true })
  const root = realpathSync(dir)
  const env = { ...process.env, ...GIT_ENV }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', env }).trim()
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) put(path, text)
    git('add', '-A', '--', ...Object.keys(files))
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  git('init', '--quiet', '--initial-branch=main')
  git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
  writeFileSync(join(root, '.git', 'info', 'exclude'), 'tools/\npr.json\n')
  const main = commit('Add tasks', { 'src/task.ts': lines(30, 'task'), 'src/list.ts': lines(30, 'list'), 'src/task.test.ts': "import { task0 } from './task'\n" })
  git('update-ref', 'refs/remotes/origin/main', main)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  const tools = join(root, 'tools')
  mkdirSync(tools)
  writeFileSync(join(tools, 'gh'), [
    '#!/bin/sh',
    'case "$1 $2" in',
    `  "pr view") if [ -f '${join(root, 'pr.json')}' ]; then cat '${join(root, 'pr.json')}'; else echo "no pull requests found for branch \\"task\\"" >&2; exit 1; fi ;;`,
    '  "pr list") exit 0 ;;',
    '  *) echo "unexpected gh $*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 })
  const openPr = (head: string, extra: Record<string, unknown> = {}) => writeFileSync(join(root, 'pr.json'), JSON.stringify({
    number: 7, state: 'OPEN', url: 'https://github.com/example/tasks/pull/7', title: 'Save task', body: 'Save the task.',
    baseRefName: 'main', headRefName: 'task', headRefOid: head, isDraft: false, author: { login: 'test' }, closingIssuesReferences: [], ...extra,
  }))
  return { root, tools, git, put, commit, openPr }
}

/** Edit lines `at` of a file's text, as a change to review. */
export const edit = (text: string, at: number[], suffix = 'changed') =>
  text.split('\n').map((line, i) => (at.includes(i) ? `${line} // ${suffix}` : line)).join('\n')

export const TASK = lines(30, 'task')
export const LIST = lines(30, 'list')

/** The environment a test runs the preview and the CLI in: the seeded git settings, the stand-in gh first on PATH. */
export function useEnv(vars: Record<string, string>): () => void {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]))
  Object.assign(process.env, vars)
  return () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}
