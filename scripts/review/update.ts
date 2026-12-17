/**
 * Releases and updates: which ReviewKit this is, whether a newer release
 * exists, and `reviewkit update`.
 *
 * An installation from the install line is a git checkout of a release tag
 * (`v1.2.3`) in ~/.reviewkit (install.sh). A newer release is a newer tag on
 * that checkout's origin, read with `git ls-remote`: no API, no token. The
 * answer is kept in the data folder for a day, so the TUI's inbox and the
 * doctor ask the network at most once a day; `reviewkit update --check` and
 * the doctor ask again when the answer is older than that.
 *
 * Nothing here updates on its own. `reviewkit update` runs the checkout's
 * install.sh with --update, which moves the checkout to the newest release
 * and re-runs the installer with the last answers.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Args } from './args'
import { openDb } from './db'
import { dataDir, dbPath } from './repo'
import { gitOk, runAsync } from './proc'
import { launchedRuns } from './run-records'
import { cliBundle, compiled } from './self'

/** How long a release check's answer is kept: a day. */
export const CHECK_TTL_MS = 24 * 60 * 60 * 1000
/** How long `git ls-remote` may take before the check gives up quietly. */
const CHECK_TIMEOUT_MS = 8_000

type Version = [number, number, number]

/** `v1.2.3` or `1.2.3` as numbers; undefined for anything else (pre-releases included). */
export function parseVersion(text: string): Version | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined
}

/** Negative when a is older than b, 0 when equal, positive when newer. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return 0
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

/** The newest release in `git ls-remote --tags` output, without its `v`; undefined when there is none. */
export function newestRelease(lsRemote: string): string | undefined {
  let best: string | undefined
  for (const line of lsRemote.split('\n')) {
    const ref = line.split('\t')[1]?.trim()
    const tag = ref?.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : undefined
    if (!tag || tag.endsWith('^{}') || !parseVersion(tag)) continue
    const version = tag.replace(/^v/, '')
    if (!best || compareVersions(version, best) > 0) best = version
  }
  return best
}

/** The folder this ReviewKit runs from (the checkout holding dist/), or undefined in a compiled executable. */
export function installRoot(): string | undefined {
  if (compiled) return undefined
  try {
    return dirname(dirname(cliBundle()))
  } catch {
    return undefined
  }
}

/** The version in the checkout's package.json. */
export function installedVersion(root: string | undefined = installRoot()): string | undefined {
  if (!root) return undefined
  try {
    return (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

/**
 * How this ReviewKit was installed, as far as updating goes:
 * `managed` is a checkout the install line manages (not on a branch), which
 * `reviewkit update` moves between releases; `clone` is a checkout on a
 * branch, someone's own clone, which they update with git; `other` is a
 * compiled executable or a folder without git (plugins).
 */
export type InstallKind = 'managed' | 'clone' | 'other'

export function installKind(root: string | undefined = installRoot()): InstallKind {
  if (!root || !existsSync(join(root, '.git'))) return 'other'
  return gitOk(['symbolic-ref', '--quiet', 'HEAD'], { cwd: root, timeout: CHECK_TIMEOUT_MS }) ? 'clone' : 'managed'
}

/** The release check's saved answer. */
export interface CheckRecord {
  /** When the network was last asked, ISO. */
  checkedAt: string
  /** The newest release then, without its `v`; absent when there was none. */
  latest?: string
}

export const checkPath = (env: NodeJS.ProcessEnv = process.env) => join(dataDir(env), 'release-check.json')

export function readCheck(path = checkPath()): CheckRecord | undefined {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as CheckRecord
    return typeof record.checkedAt === 'string' ? record : undefined
  } catch {
    return undefined
  }
}

function writeCheck(record: CheckRecord, path = checkPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(record) + '\n')
  } catch {
    // A check that can't be saved is asked again next time; nothing else depends on it.
  }
}

/** Whether a saved answer is recent enough to use instead of asking. */
export function isFresh(record: CheckRecord | undefined, now = Date.now()): boolean {
  if (!record) return false
  const at = Date.parse(record.checkedAt)
  return Number.isFinite(at) && now - at < CHECK_TTL_MS && at <= now
}

/** What the person is told: a newer release, or nothing. */
export interface UpdateInfo {
  current: string
  latest: string
}

/** A newer release than `current`, from a check's answer. */
export function updateFrom(current: string | undefined, record: CheckRecord | undefined): UpdateInfo | undefined {
  if (!current || !record?.latest) return undefined
  return compareVersions(record.latest, current) > 0 ? { current, latest: record.latest } : undefined
}

/** One line that says a newer release exists and how to get it. */
export function updateNotice(info: UpdateInfo): string {
  return `ReviewKit ${info.latest} is available (you have ${info.current}): run \`reviewkit update\``
}

/** Ask the checkout's origin for its release tags, without blocking. Resolves undefined when it can't be asked. */
function lsRemote(root: string): Promise<string | undefined> {
  return runAsync('git', ['ls-remote', '--tags', '--refs', 'origin'], { cwd: root, timeout: CHECK_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
    .then((out) => out, () => undefined)
}

/**
 * Whether a newer release exists, for a managed installation: the saved
 * answer when it is under a day old (or `force` is off and the network fails),
 * else a fresh `git ls-remote`. Never throws; undefined means nothing to say.
 */
export async function checkForUpdate({ force = false, root = installRoot(), now = Date.now(), ask = lsRemote, path = checkPath() }: {
  force?: boolean
  root?: string
  now?: number
  ask?: (root: string) => Promise<string | undefined>
  path?: string
} = {}): Promise<{ info?: UpdateInfo; record?: CheckRecord; current?: string }> {
  const current = installedVersion(root)
  if (!root || installKind(root) !== 'managed') return { current }
  let record = readCheck(path)
  if (force || !isFresh(record, now)) {
    const out = await ask(root)
    if (out !== undefined) {
      record = { checkedAt: new Date(now).toISOString(), ...(newestRelease(out) ? { latest: newestRelease(out) } : {}) }
      writeCheck(record, path)
    }
  }
  return { info: updateFrom(current, record), record, current }
}

/** The reviews a launcher runs now, in every repository, one line each; empty when the state database can't be read. */
function reviewsRunning(): string[] {
  const path = dbPath()
  if (!existsSync(path)) return []
  try {
    const db = openDb(path)
    try {
      return launchedRuns(db).map((run) => `${run.id} in ${run.root}`)
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

/** `reviewkit update [--check]`. */
export async function main({ values }: Args): Promise<void> {
  const root = installRoot()
  const kind = installKind(root)
  const current = installedVersion(root) ?? 'unknown'

  if (values.check) {
    if (kind !== 'managed') {
      console.log(`ReviewKit ${current}. ${kind === 'clone' ? `This is a clone on a branch (${root}); \`git pull\` there to update.` : 'This installation updates the way it was installed.'}`)
      return
    }
    const { info, record } = await checkForUpdate({ force: true, root })
    if (info) console.log(updateNotice(info))
    else if (record) console.log(`ReviewKit ${current} is the newest release.`)
    else {
      console.log(`ReviewKit ${current}. Couldn't reach ${root}'s origin to check for a newer release.`)
      process.exitCode = 1
    }
    return
  }

  if (kind === 'other' || !root) {
    console.error('reviewkit update: this installation isn\'t a git checkout. Update it the way you installed it (a plugin updates through its host).')
    process.exitCode = 1
    return
  }
  if (kind === 'clone') {
    console.error(`reviewkit update: ${root} is a clone on a branch, so it's yours to update: \`git -C ${root} pull\`, then \`${join(root, 'install.sh')} --yes\`. Or switch to the managed install with the install line:\n  curl -fsSL https://raw.githubusercontent.com/MBrunoS/reviewkit/main/install.sh | bash`)
    process.exitCode = 1
    return
  }
  const running = reviewsRunning()
  if (running.length) {
    console.error(`reviewkit update: ${running.length === 1 ? 'a review is' : `${running.length} reviews are`} running (${running.join('; ')}). Update once ${running.length === 1 ? 'it finishes' : 'they finish'}, so no review switches versions halfway.`)
    process.exitCode = 1
    return
  }
  const r = spawnSync('bash', [join(root, 'install.sh'), '--update', '--yes'], { stdio: 'inherit' })
  if (r.status !== 0) process.exitCode = r.status ?? 1
}
