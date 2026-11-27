/**
 * Which package manager installs a repository, decided once (#148) for the
 * revert check (revert-check.ts) and hand-off preparation (prepare.ts), so
 * the two install the same repository the same way:
 *
 *   1. `packageManager` in the root package.json, when it names npm, pnpm,
 *      yarn or bun with a full version. Anything else is refused: guessing
 *      would install with a tool the repository didn't ask for.
 *   2. Otherwise the root's lockfiles, in this order: pnpm-lock.yaml, then
 *      yarn.lock, then bun.lock or bun.lockb. A repository with more than one
 *      takes the first.
 *   3. Otherwise npm.
 *
 * The install is locked when the chosen manager's own lockfile is there:
 * `npm ci`, `--immutable` for Yarn 2 or later (declared as such), and
 * `--frozen-lockfile` for pnpm, Yarn 1 and bun. A lockfile of another manager
 * doesn't lock it.
 */

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun'

/** Each package manager's lockfiles: a run in a worktree looks for exactly these. */
export const LOCKFILES: Record<PackageManager, string[]> = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'], pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], bun: ['bun.lock', 'bun.lockb'],
}

export interface PackageManagerChoice {
  manager: PackageManager
  /** Its own lockfile is there, so the install must match it. */
  locked: boolean
  /** Yarn 2 or later, as `packageManager` declares it: `--immutable`, not `--frozen-lockfile`. */
  yarnModern: boolean
}

/** The package manager for a root `package.json` (`{}` when there is none) and the root's files (its lockfiles, at least). */
export function detectPackageManager(manifest: { packageManager?: unknown }, files: string[]): PackageManagerChoice {
  const declared = manifest.packageManager
  if (declared !== undefined && (typeof declared !== 'string' || !/^(npm|pnpm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(declared))) {
    throw new Error('Unsupported package manager in package.json; choose installation instructions explicitly')
  }
  const manager: PackageManager = typeof declared === 'string' ? declared.split('@')[0] as PackageManager
    : files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn'
    : files.some((file) => LOCKFILES.bun.includes(file)) ? 'bun' : 'npm'
  const locked = files.some((file) => LOCKFILES[manager].includes(file))
  const yarnModern = manager === 'yarn' && typeof declared === 'string' && Number(declared.split('@')[1].split('.')[0]) >= 2
  return { manager, locked, yarnModern }
}

/** The install command's arguments that hold it to the lockfile, before any flags of the caller's own. */
export function lockedInstall({ manager, locked, yarnModern }: PackageManagerChoice): string[] {
  if (manager === 'npm') return [locked ? 'ci' : 'install']
  return ['install', ...(locked ? [yarnModern ? '--immutable' : '--frozen-lockfile'] : [])]
}
