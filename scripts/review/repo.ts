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
 * key (repoKey).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.REVIEWKIT_DATA_DIR) return env.REVIEWKIT_DATA_DIR
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'reviewkit')
}

/** The user's state database. */
export function dbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.REVIEWKIT_STATE_DB || join(dataDir(env), 'state.db')
}

/** The file in a PR's workspace folder that names the state database its runs are recorded in. */
export const WORKSPACE_OWNER_FILE = '.state-db'

/** The state database's path as an owner marker stores it: absolute, with links resolved where it exists. */
function ownerPath(env: NodeJS.ProcessEnv): string {
  const path = resolve(dbPath(env))
  try { return realpathSync(path) } catch { return path }
}

/**
 * Which state database a PR's workspace folder (`.review/pr-<N>/`) belongs
 * to: `ours` when its marker names this one, `foreign` with the other path
 * when it names another, `unknown` when the folder has no marker (made before
 * markers existed, or not made by a run start).
 */
export function workspaceOwner(prDir: string, env: NodeJS.ProcessEnv = process.env): { owner: 'ours' | 'unknown' } | { owner: 'foreign'; path: string } {
  const marker = join(prDir, WORKSPACE_OWNER_FILE)
  if (!existsSync(marker)) return { owner: 'unknown' }
  const path = readFileSync(marker, 'utf8').trim()
  if (!path) return { owner: 'unknown' }
  return path === ownerPath(env) ? { owner: 'ours' } : { owner: 'foreign', path }
}

/** Mark a PR's workspace folder as this state database's. Call only after workspaceOwner found it ours or unknown. */
export function markWorkspaceOwner(prDir: string, env: NodeJS.ProcessEnv = process.env): void {
  writeFileSync(join(prDir, WORKSPACE_OWNER_FILE), ownerPath(env) + '\n')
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

/**
 * The key every checkout and worktree of the repository at `root` shares:
 * its normalised `origin` URL; else its first root commit (the smallest, when
 * there are several); else its git dir, for a repo with no commits. Changing
 * `origin` to another repo, or adding one, starts a new set of records.
 */
export function repoKey(root: string): string {
  const git = (args: string[]) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  }
  const remote = git(['remote', 'get-url', 'origin'])
  if (remote) return normaliseRemote(remote)
  // Walks the whole history, but only for a repo with no remote.
  const rootCommit = git(['rev-list', '--max-parents=0', 'HEAD']).split('\n').filter(Boolean).sort()[0]
  return rootCommit ?? `gitdir:${git(['rev-parse', '--path-format=absolute', '--git-common-dir'])}`
}
