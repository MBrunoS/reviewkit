/** Optional, reviewer-selected worktree preparation. Never starts an app. */
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { usageError, type Args } from './args'
import { openRun } from './run-context'
import { APP_WORKTREE_PREFIX, worktreeOwner } from './cleanup'
import { noInput } from './spawn'

export interface PreparationPlan {
  manager: string
  install: string[]
  start?: string[]
  /** Why installation is refused: the repository configures code its package manager runs during install. */
  blocked?: string
  limitations: string[]
}

/** Package-manager settings that make the installer itself run repository code, whatever the script flags say. */
export function installerCodeSettings(manager: string, config: { yarnrcYml?: string; yarnrc?: string }): string[] {
  if (manager !== 'yarn') return []
  return [
    ...(/^\s*yarnPath\s*:/m.test(config.yarnrcYml ?? '') ? ['yarnPath in .yarnrc.yml'] : []),
    ...(/^\s*plugins\s*:/m.test(config.yarnrcYml ?? '') ? ['plugins in .yarnrc.yml'] : []),
    ...(/^\s*["']?yarn-path["']?\s/m.test(config.yarnrc ?? '') ? ['yarn-path in .yarnrc'] : []),
  ]
}

/** Each package manager's lockfiles: a run in a worktree looks for exactly these. */
const LOCKFILES: Record<string, string[]> = { npm: ['package-lock.json', 'npm-shrinkwrap.json'], pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], bun: ['bun.lock', 'bun.lockb'] }

export function preparationPlan(manifest: { packageManager?: unknown; scripts?: unknown }, files: string[], config: { yarnrcYml?: string; yarnrc?: string } = {}): PreparationPlan {
  const declared = manifest.packageManager
  if (declared !== undefined && (typeof declared !== 'string' || !/^(npm|pnpm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(declared))) {
    throw new Error('Unsupported package manager in package.json; choose installation instructions explicitly')
  }
  const manager = typeof declared === 'string' ? declared.split('@')[0]
    : files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn'
    : files.some((file) => /^bun\.lockb?$/.test(file)) ? 'bun' : 'npm'
  const locked = files.some((file) => LOCKFILES[manager].includes(file))
  const yarnModern = manager === 'yarn' && typeof declared === 'string' && Number(declared.split('@')[1].split('.')[0]) >= 2
  const install = manager === 'npm' ? [locked ? 'ci' : 'install', '--ignore-scripts']
    : yarnModern ? ['install', ...(locked ? ['--immutable'] : []), '--mode=skip-builds']
    : ['install', ...(locked ? ['--frozen-lockfile'] : []), '--ignore-scripts', ...(manager === 'pnpm' ? ['--ignore-pnpmfile'] : [])]
  const scripts = manifest.scripts && typeof manifest.scripts === 'object' ? manifest.scripts as Record<string, unknown> : {}
  const script = ['dev', 'start'].find((name) => typeof scripts[name] === 'string' && scripts[name].trim())
  const settings = installerCodeSettings(manager, config)
  return {
    manager, install, ...(script ? { start: [manager, 'run', script] } : {}),
    ...(settings.length ? { blocked: `the pull request sets ${settings.join(' and ')}, which ${manager} runs as code during install` } : {}),
    limitations: [
      'Install lifecycle scripts were not run; native builds or code generation may still be needed.',
      'Installation still trusts the repository’s package-manager configuration (registries, resolutions, patches); prepare only pull requests you are willing to install.',
      ...(!locked ? ['No lockfile: dependency versions may differ from the author’s installation.'] : []),
      ...(!script ? ['No dev or start script in the root package.json; choose the app workspace and startup command.'] : []),
    ],
  }
}

/** A lock left by a prepare that was killed (its process is gone) is stale and replaced; a live one refuses. */
export function takeLock(lock: string): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lock)
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const pid = Number((existsSync(join(lock, 'pid')) ? readFileSync(join(lock, 'pid'), 'utf8') : '').trim())
      if (!Number.isInteger(pid) || pid <= 0 || alive(pid)) break
      rmSync(lock, { recursive: true, force: true })
    }
  }
  throw new Error('worktree preparation is already running; wait for it before retrying')
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

export interface Preparation {
  run: string
  head: string
  path: string
  level: 'worktree'
  installed: boolean
  plan?: PreparationPlan
  limitations: string[]
}

export function main({ positionals, values }: Args): void {
  if (positionals.length !== 1) usageError('usage: reviewkit prepare <run> [--install]')
  const { db, run } = openRun(positionals[0])
  try {
    if (run.state !== 'active') throw new Error(`run ${run.id} is ${run.state}`)
    if (run.mode === 'headless' || process.env.REVIEWKIT_HEADLESS_RUN) throw new Error('headless Phase A does not prepare or execute PR code')
    if (run.waitingFor === 'confirmation') throw new Error(`run ${run.id} is awaiting confirmation`)
    const ws = join(run.root, run.workspace)
    const lock = join(ws, 'prepare.lock')
    takeLock(lock)
    try {
      const path = join(tmpdir(), `${APP_WORKTREE_PREFIX}${run.id}`)
      const marker = join(ws, 'app-preparation.json')
      const git = (args: string[], cwd = run.root) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: noInput('pipe') }).trim()
      const prior: Preparation | undefined = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : undefined
      const reused = existsSync(path)
      if (reused) {
        const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
        if (worktreeOwner(path) !== common || git(['rev-parse', 'HEAD'], path) !== run.head || prior?.run !== run.id || prior.head !== run.head || prior.path !== path) {
          throw new Error(`refusing to reuse ${path}: it is not this run’s pinned worktree`)
        }
        if (git(['status', '--porcelain', '--untracked-files=no'], path)) throw new Error(`refusing to reuse ${path}: reviewed files were modified`)
      } else git(['worktree', 'add', '--detach', path, run.head])
      const result: Preparation = {
        run: run.id, head: run.head, path, level: 'worktree', installed: reused && prior?.installed === true,
        limitations: ['App not started; database, logins, flags and seed data are not prepared.'],
      }
      // Record ownership before any dependency install so even a failed install can be cleaned up.
      writeFileSync(marker, JSON.stringify(result, null, 2) + '\n')
      const manifestPath = join(path, 'package.json')
      if (!existsSync(manifestPath)) result.limitations.push('No root package.json; dependency installation and startup need project instructions.')
      else {
        const readConfig = (file: string) => existsSync(join(path, file)) ? readFileSync(join(path, file), 'utf8') : undefined
        result.plan = preparationPlan(JSON.parse(readFileSync(manifestPath, 'utf8')), Object.values(LOCKFILES).flat().filter((file) => existsSync(join(path, file))),
          { yarnrcYml: readConfig('.yarnrc.yml'), yarnrc: readConfig('.yarnrc') })
        if (values.install && !result.installed && result.plan.blocked) {
          result.limitations.push(`Dependency installation refused: ${result.plan.blocked}. Inspect that file, then install yourself if you trust it.`)
        } else if (values.install && !result.installed) {
          const log = openSync(join(ws, 'prepare-install.log'), 'w', 0o600)
          try {
            const installed = spawnSync(result.plan.manager, result.plan.install, { cwd: path, stdio: ['ignore', log, log], timeout: 300_000 })
            result.installed = installed.status === 0
            if (!result.installed) result.limitations.push(`Dependency installation failed (${installed.error?.message ?? `exit ${installed.status}`}); see prepare-install.log.`)
          } finally { closeSync(log) }
        }
        if (!result.installed && !result.plan.blocked) result.limitations.push('Dependencies are not installed; rerun prepare with --install after selecting worktree preparation.')
        result.limitations.push(...result.plan.limitations)
      }
      writeFileSync(marker, JSON.stringify(result, null, 2) + '\n')
      console.log(JSON.stringify(result))
    } finally { rmSync(lock, { recursive: true, force: true }) }
  } finally { db.close() }
}
