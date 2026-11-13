import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dataDir, dbPath, normaliseRemote, repoKey } from '../../../scripts/review/repo'
import { openRepoDb } from '../../../scripts/review/state'

describe('dataDir and dbPath', () => {
  it('prefer REVIEWKIT_DATA_DIR, then XDG_DATA_HOME, then ~/.local/share', () => {
    expect(dataDir({ REVIEWKIT_DATA_DIR: '/a', XDG_DATA_HOME: '/b', HOME: '/h' })).toBe('/a')
    expect(dataDir({ XDG_DATA_HOME: '/b', HOME: '/h' })).toBe('/b/reviewkit')
    expect(dataDir({ HOME: '/h' })).toBe('/h/.local/share/reviewkit')
    expect(dbPath({ XDG_DATA_HOME: '/b' })).toBe('/b/reviewkit/state.db')
  })

  it('lets REVIEWKIT_STATE_DB override the whole path', () => {
    expect(dbPath({ REVIEWKIT_STATE_DB: '/t/s.db', REVIEWKIT_DATA_DIR: '/a' })).toBe('/t/s.db')
  })
})

describe('normaliseRemote', () => {
  it('gives SSH, scp-like and HTTPS spellings of one remote the same key', () => {
    for (const url of [
      'git@github.com:Owner/Repo.git',
      'ssh://git@github.com:22/Owner/Repo',
      'https://user:token@GitHub.com/Owner/Repo.git',
      'https://github.com/Owner/Repo/',
      'git://github.com/Owner/Repo.git',
    ]) expect(normaliseRemote(url)).toBe('github.com/Owner/Repo')
  })

  it('keeps local paths apart from hosts', () => {
    expect(normaliseRemote('/srv/git/repo.git')).toBe('file/srv/git/repo')
    expect(normaliseRemote('file:///srv/git/repo.git')).toBe('file/srv/git/repo')
  })
})

let dir: string
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
function repo(name: string, remote?: string): string {
  const root = join(dir, name)
  mkdirSync(root)
  git(root, 'init', '-q', '-b', 'main')
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'root')
  if (remote) git(root, 'remote', 'add', 'origin', remote)
  return root
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-repo-'))
  process.env.REVIEWKIT_STATE_DB = join(dir, 'data', 'state.db')
})
afterEach(() => {
  delete process.env.REVIEWKIT_STATE_DB
  rmSync(dir, { recursive: true, force: true })
})

describe('repoKey', () => {
  it('uses the normalised origin', () => {
    expect(repoKey(repo('a', 'https://me:secret@Example.com/o/r.git'))).toBe('example.com/o/r')
  })

  it('falls back to the first root commit without a remote, and to the git dir without commits', () => {
    const root = repo('a')
    expect(repoKey(root)).toBe(git(root, 'rev-parse', 'HEAD'))
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    git(empty, 'init', '-q')
    expect(repoKey(empty)).toMatch(/^gitdir:.*empty\/\.git$/)
  })

  it('gives a worktree the same key as its main checkout', () => {
    const root = repo('a', 'git@example.com:o/r.git')
    git(root, 'worktree', 'add', '-q', join(dir, 'wt'))
    expect(repoKey(join(dir, 'wt'))).toBe(repoKey(root))
  })
})

describe('openRepoDb', () => {
  it('opens every clone and worktree of a repo as one repo row, and another repo as its own', () => {
    const a = repo('a', 'https://example.com/o/r.git')
    const b = repo('b', 'git@example.com:o/r.git')
    git(a, 'worktree', 'add', '-q', join(dir, 'wt'))
    const other = repo('c', 'git@example.com:o/other.git')
    const ids = [a, b, join(dir, 'wt'), other].map((root) => {
      const { db, repo: id } = openRepoDb(root)
      db.close()
      return id
    })
    expect(ids[1]).toBe(ids[0])
    expect(ids[2]).toBe(ids[0])
    expect(ids[3]).not.toBe(ids[0])
  })
})
