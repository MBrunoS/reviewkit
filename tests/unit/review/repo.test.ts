import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dataDir, dbPath, legacyDbPath, normaliseRemote, repoIdentity } from '../../../scripts/review/repo'
import { findingsOf } from '../../../scripts/review/findings'
import { getRun, openDb, openRepoDb, runsOf, stagesOf, type Db } from '../../../scripts/review/state'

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

describe('repoIdentity', () => {
  it('uses the normalised origin, and strips credentials from the stored remote', () => {
    const root = repo('a', 'https://me:secret@Example.com/o/r.git')
    // With a remote, the root commit (a walk of the whole history) is only looked up on request.
    expect(repoIdentity(root)).toEqual({ key: 'example.com/o/r', remote: 'https://Example.com/o/r.git', rootCommit: null })
    expect(repoIdentity(root, true).rootCommit).toBe(git(root, 'rev-list', '--max-parents=0', 'HEAD'))
  })

  it('falls back to the first root commit without a remote, and to the git dir without commits', () => {
    const root = repo('a')
    const commit = git(root, 'rev-parse', 'HEAD')
    expect(repoIdentity(root)).toEqual({ key: commit, remote: null, rootCommit: commit })
    const empty = join(dir, 'empty')
    mkdirSync(empty)
    git(empty, 'init', '-q')
    expect(repoIdentity(empty).key).toMatch(/^gitdir:.*empty\/\.git$/)
  })

  it('gives a worktree the same identity as its main checkout', () => {
    const root = repo('a', 'git@example.com:o/r.git')
    git(root, 'worktree', 'add', '-q', join(dir, 'wt'))
    expect(repoIdentity(join(dir, 'wt')).key).toBe(repoIdentity(root).key)
  })
})

/** A clone's database as ReviewKit v7 left it, with one finished run and one active. */
function legacy(root: string): string {
  const path = legacyDbPath(root)
  const old = openDb(path, undefined, 7)
  const run = old.prepare(
    `INSERT INTO runs (id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at)
     VALUES (?, ?, ?, ?, 'b', 'b', ?, 'standard', 0, ?, ?, '2026-01-01T00:00:00.000Z')`,
  )
  run.run('5-1', 5, 1, root, 'h1', null, 'finished')
  run.run('5-2', 5, 2, root, 'h2', '5-1', 'active')
  old.exec(`INSERT INTO stages (run, stage, state) VALUES ('5-1', 'plan', 'done'), ('5-2', 'plan', 'running');
    INSERT INTO findings (run, finding_id, category, risk, path, start_line, end_line, quote, rule, evidence)
      VALUES ('5-1', 'f1', 'Blocker', 'H', 'a.ts', 1, 1, 'q', 'r', 'e');
    INSERT INTO run_sequences (pr, seq) VALUES (5, 2);`)
  old.close()
  return path
}

const close = (o: { db: Db }) => o.db.close()

describe('importing a per-clone database', () => {
  it('copies it in once under the repo, and keeps the old file as state.db.imported', () => {
    const root = repo('a', 'git@example.com:o/r.git')
    const path = legacy(root)
    const first = openRepoDb(root)
    const runs = runsOf(first.db, first.repo, 5)
    expect(runs.map((r) => [r.id, r.state, r.previous])).toEqual([['5-2', 'active', '5-1'], ['5-1', 'finished', null]])
    expect(findingsOf(first.db, runs[1].key).map((f) => f.findingId)).toEqual(['f1'])
    expect(stagesOf(first.db, runs[0].key)[0]).toMatchObject({ stage: 'plan', state: 'running' })
    expect(existsSync(path)).toBe(false)
    expect(existsSync(`${path}.imported`)).toBe(true)
    close(first)

    const again = openRepoDb(root)
    expect(runsOf(again.db, again.repo, 5)).toHaveLength(2)
    close(again)
  })

  it("doesn't import twice when it stopped before renaming the old file", () => {
    const root = repo('a')
    const path = legacy(root)
    close(openRepoDb(root))
    copyFileSync(`${path}.imported`, path)
    rmSync(`${path}.imported`)
    const reopened = openRepoDb(root)
    expect(runsOf(reopened.db, reopened.repo, 5)).toHaveLength(2)
    expect(existsSync(path)).toBe(false)
    close(reopened)
  })

  it('gives a second clone of the same repo new run numbers where ids collide', () => {
    const a = repo('a', 'https://example.com/o/r.git')
    const b = join(dir, 'b')
    git(dir, 'clone', '-q', a, b)
    git(b, 'remote', 'set-url', 'origin', 'git@example.com:o/r.git')
    legacy(a)
    legacy(b)
    close(openRepoDb(a))
    const { db, repo: id } = openRepoDb(b)
    expect(runsOf(db, id, 5).map((r) => [r.id, r.root === b ? 'b' : 'a', r.state, r.previous])).toEqual([
      ['5-4', 'b', 'abandoned', '5-3'],
      ['5-3', 'b', 'finished', null],
      ['5-2', 'a', 'active', '5-1'],
      ['5-1', 'a', 'finished', null],
    ])
    expect(findingsOf(db, getRun(db, id, '5-3')!.key).map((f) => f.findingId)).toEqual(['f1'])
    db.close()
  })

  it('leaves the old file alone when REVIEWKIT_STATE_DB points at it', () => {
    const root = repo('a')
    const path = legacy(root)
    process.env.REVIEWKIT_STATE_DB = path
    const opened = openRepoDb(root)
    expect(runsOf(opened.db, opened.repo, 5)).toHaveLength(2)
    expect(existsSync(path)).toBe(true)
    close(opened)
  })
})
