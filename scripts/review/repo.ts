/**
 * Where the state database lives, and which repository a checkout belongs to.
 *
 * One database per user, in the data folder: `$REVIEWKIT_DATA_DIR/state.db`,
 * else `$XDG_DATA_HOME/reviewkit/state.db`, else
 * `~/.local/share/reviewkit/state.db`. It mirrors `configDir()` in
 * settings.ts, but it is data, so it stays out of the config folder that
 * people sync or commit with their dotfiles. `REVIEWKIT_STATE_DB` overrides
 * the whole path, for tests.
 *
 * Every checkout and worktree of one repository resolves to the same repo
 * key: its normalised `origin` URL, or, with no remote, its first root commit.
 */
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REVIEWKIT_DATA_DIR) return env.REVIEWKIT_DATA_DIR
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'reviewkit')
}

/** The user's state database. */
export function dbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.REVIEWKIT_STATE_DB || join(dataDir(env), 'state.db')
}

/**
 * A remote URL as a key that every spelling of it shares: no scheme, no
 * credentials, no port, no `.git` suffix, lower-case host.
 * `git@github.com:o/r.git`, `ssh://git@github.com:22/o/r` and
 * `https://user:token@GitHub.com/o/r.git` are all `github.com/o/r`.
 */
export function normaliseRemote(url: string): string {
  let rest = url.trim()
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest)
  let host: string
  let path: string
  if (scheme) {
    rest = rest.slice(scheme[0].length)
    const slash = rest.indexOf('/')
    host = slash < 0 ? rest : rest.slice(0, slash)
    path = slash < 0 ? '' : rest.slice(slash + 1)
    if (scheme[1].toLowerCase() === 'file') return `file/${rest.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '')}`
  } else {
    // scp-like: [user@]host:path. A local path has no colon before its first slash.
    const m = /^([^/:]+):(.*)$/.exec(rest)
    if (!m) return `file/${rest.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '')}`
    host = m[1]
    path = m[2]
  }
  host = host.slice(host.lastIndexOf('@') + 1).replace(/:\d*$/, '').toLowerCase()
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').replace(/\/+$/, '')
  return path ? `${host}/${path}` : host
}

export interface RepoIdentity {
  /** The normalised origin URL; else the first root commit; else the git dir, for a repo with no commits. */
  key: string
  /** `origin`'s URL with any credentials removed, or null. */
  remote: string | null
  /** The repo's first root commit (the smallest, when there are several), or null: not looked up when there's a remote, unless asked for. */
  rootCommit: string | null
}

const stripCredentials = (url: string) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1')

/**
 * The identity of the repository at `root`. Finding the root commit walks the
 * whole history, so with a remote it's skipped unless `withRootCommit`: the
 * remote is the key, and the root commit only helps match a repo's row from
 * before it had one.
 */
export function repoIdentity(root: string, withRootCommit = false): RepoIdentity {
  const git = (args: string[]) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  }
  const remote = git(['remote', 'get-url', 'origin']) || null
  const rootCommit = remote && !withRootCommit ? null : git(['rev-list', '--max-parents=0', 'HEAD']).split('\n').filter(Boolean).sort()[0] ?? null
  const key = remote ? normaliseRemote(remote)
    : rootCommit ?? `gitdir:${git(['rev-parse', '--path-format=absolute', '--git-common-dir'])}`
  return { key, remote: remote && stripCredentials(remote), rootCommit }
}

/** Where ReviewKit kept a clone's database before it moved to the data folder. */
export function legacyDbPath(root: string): string {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()
  return join(common, 'reviewkit', 'state.db')
}
