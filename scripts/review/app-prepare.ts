/**
 * The app worktree a run ReviewKit drives gets before its execute session (#185).
 * The launcher makes it, so the agent never has to: a detached checkout of the
 * run's pinned head at the path `prepare` uses (`<tmp>/reviewkit-app-<run>`),
 * with the repository's dependencies installed, install scripts included.
 * That runs the PR's code as the person, like the revert check, and only in a
 * repository they allowed it in (the caller checks). The record the agent reads
 * is the workspace's `app-preparation.json`, the one `prepare` writes, which
 * `cleanup` and the end-of-review trim use to remove the worktree.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git as runGit, onPath } from './proc'
import { APP_WORKTREE_PREFIX, worktreeOwner } from './cleanup'
import { LOCKFILES } from './package-manager'
import { revertInstall } from './revert-check'
import { runGroup } from './process-group'
import type { Preparation } from './prepare'
import type { Run } from './run-records'

/** The longest the install may take: the revert check's ceiling, which covers a cold install of a typical app. */
export const APP_INSTALL_CEILING_MS = 15 * 60_000

/** The log of the launcher's install, in the run's workspace. */
export const APP_INSTALL_LOG = 'app-install.log'

export interface AppPrepareOptions {
  signal?: AbortSignal
  /** What the install runs with: the launcher passes the environment without secrets. */
  env: NodeJS.ProcessEnv
  ceilingMs?: number
}

/**
 * Make or reuse the run's app worktree, install into it, and write
 * `app-preparation.json`. A failed install is not an error: the record says
 * `installed: false` and why, and the execute session follows the project's
 * notes from there. Throws when the worktree can't be made, or a directory is
 * already there that isn't this run's pinned, unmodified worktree.
 */
export async function prepareApp(run: Pick<Run, 'id' | 'root' | 'workspace' | 'head'>, { signal, env, ceilingMs = APP_INSTALL_CEILING_MS }: AppPrepareOptions): Promise<Preparation> {
  const ws = join(run.root, run.workspace)
  const path = join(tmpdir(), `${APP_WORKTREE_PREFIX}${run.id}`)
  const marker = join(ws, 'app-preparation.json')
  const git = (args: string[], cwd = run.root) => runGit(args, { cwd, stderr: 'pipe' })
  const prior: Preparation | undefined = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : undefined
  const reused = existsSync(path)
  if (reused) {
    const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    if (worktreeOwner(path) !== common || git(['rev-parse', 'HEAD'], path) !== run.head || prior?.run !== run.id || prior.head !== run.head || prior.path !== path) {
      throw new Error(`refusing to reuse ${path}: it is not this run's pinned worktree`)
    }
    if (git(['status', '--porcelain', '--untracked-files=no'], path)) throw new Error(`refusing to reuse ${path}: reviewed files were modified`)
  } else git(['worktree', 'add', '--detach', path, run.head])

  const result: Preparation = {
    run: run.id, head: run.head, path, level: 'worktree', installed: reused && prior?.installed === true,
    limitations: ['ReviewKit installed the dependencies, install scripts included. The app, its database, logins, flags and seed data are not prepared: the project notes say how.'],
  }
  // Recorded before the install, so even a failed or killed one can be cleaned up.
  mkdirSync(ws, { recursive: true })
  writeFileSync(marker, JSON.stringify(result, null, 2) + '\n')

  const manifestPath = join(path, 'package.json')
  if (!existsSync(manifestPath)) result.limitations.push('No root package.json: nothing was installed; the project notes say how.')
  else if (!result.installed) {
    const [manager, args] = revertInstall(JSON.parse(readFileSync(manifestPath, 'utf8')), Object.values(LOCKFILES).flat().filter((file) => existsSync(join(path, file))))
    if (!onPath(manager)) result.limitations.push(`${manager} is not installed: nothing was installed.`)
    else {
      const out = await runGroup(manager, args, { cwd: path, env, signal, timeoutMs: ceilingMs })
      writeFileSync(join(ws, APP_INSTALL_LOG), `${out.stdout}${out.stderr}`.slice(-1_000_000), { mode: 0o600 })
      result.installed = out.code === 0 && !out.error && !out.stopped
      if (!result.installed) {
        result.limitations.push(`The install failed (${out.stopped ?? out.error?.message ?? `exit ${out.code}`}); see ${APP_INSTALL_LOG}. Install it the way the project notes say.`)
      }
    }
  }
  writeFileSync(marker, JSON.stringify(result, null, 2) + '\n')
  return result
}
