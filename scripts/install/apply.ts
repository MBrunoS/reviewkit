// Carries out an install plan and records it in a manifest
// (`<config dir>/install.json`). Shared settings live outside the
// manifest, so a re-run removes what's no longer chosen and --uninstall
// removes exactly what was installed. A file is only ever replaced or removed
// when it's still ours: a link into this clone, or a file whose content is
// what we wrote. Anything else is reported and left alone.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Action, Choices, Env, SavedChoices } from './plan'
import { settingsPath, setupSettings } from '../review/settings'

export interface ManifestEntry {
  path: string
  kind: 'link' | 'write'
  target?: string
  sha256?: string
}

export interface Manifest {
  version: 1
  root: string
  choices: SavedChoices
  files: ManifestEntry[]
  /** Folders the installer created, removed on uninstall when empty. */
  dirs: string[]
}

export type Outcome = 'created' | 'updated' | 'unchanged' | 'removed' | 'skipped'
export interface Result {
  path: string
  outcome: Outcome
  why?: string
}

export const manifestPath = (env: Env) => join(env.configDir, 'install.json')
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
// rmSync refuses a symlink that points at a folder ("Path is a directory"):
// unlink removes the link itself and never follows it.
const removeFile = (p: string) => unlinkSync(p)

export function readManifest(env: Env): Manifest | null {
  const file = manifestPath(env)
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

function lexists(p: string): boolean {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** Is the file at `path` still what we installed (or an older link into this clone)? */
function isOurs(path: string, env: Env, recorded?: ManifestEntry): boolean {
  if (!lexists(path)) return false
  const st = lstatSync(path)
  if (st.isSymbolicLink()) {
    const to = readlinkSync(path)
    return to === recorded?.target || to.startsWith(env.root + '/')
  }
  if (!st.isFile() || !recorded?.sha256) return false
  return sha(readFileSync(path, 'utf8')) === recorded.sha256
}

function ensureDir(dir: string, created: Set<string>, dryRun: boolean) {
  const missing: string[] = []
  for (let d = dir; !existsSync(d) && d !== dirname(d); d = dirname(d)) missing.push(d)
  if (!dryRun && missing.length) mkdirSync(dir, { recursive: true })
  for (const d of missing) created.add(d)
}

export function applyPlan(actions: Action[], choices: SavedChoices, env: Env, opts: { dryRun?: boolean } = {}): Result[] {
  const dryRun = Boolean(opts.dryRun)
  const prev = readManifest(env)
  const recorded = new Map((prev?.files ?? []).map((f) => [f.path, f]))
  const results: Result[] = []
  const files: ManifestEntry[] = []
  const dirs = new Set(prev?.dirs ?? [])
  const settingsEnv = { REVIEWKIT_CONFIG_DIR: env.configDir }
  const sharedSettings = settingsPath(settingsEnv)

  // What the previous install had and this one doesn't.
  const wanted = new Set(actions.map((a) => a.path))
  for (const old of prev?.files ?? []) {
    if (old.path === sharedSettings || wanted.has(old.path) || !lexists(old.path)) continue
    if (isOurs(old.path, env, old)) {
      if (!dryRun) removeFile(old.path)
      results.push({ path: old.path, outcome: 'removed' })
    } else results.push({ path: old.path, outcome: 'skipped', why: 'changed since it was installed; left in place' })
  }

  for (const a of actions) {
    if (a.kind === 'settings') {
      results.push({ path: a.path, outcome: setupSettings(settingsEnv, { settings: choices.settings, dryRun }) })
      continue
    }
    const rec = recorded.get(a.path)
    const exists = lexists(a.path)
    if (a.kind === 'link') {
      if (exists && lstatSync(a.path).isSymbolicLink() && readlinkSync(a.path) === a.target) {
        results.push({ path: a.path, outcome: 'unchanged' })
        files.push({ path: a.path, kind: 'link', target: a.target })
        continue
      }
      if (exists && !isOurs(a.path, env, rec)) {
        results.push({ path: a.path, outcome: 'skipped', why: 'something else is already there' })
        continue
      }
      ensureDir(dirname(a.path), dirs, dryRun)
      if (!dryRun) {
        if (exists) removeFile(a.path)
        symlinkSync(a.target, a.path)
      }
      results.push({ path: a.path, outcome: exists ? 'updated' : 'created' })
      files.push({ path: a.path, kind: 'link', target: a.target })
    } else {
      const hash = sha(a.content)
      if (exists && lstatSync(a.path).isFile() && sha(readFileSync(a.path, 'utf8')) === hash) {
        results.push({ path: a.path, outcome: 'unchanged' })
        files.push({ path: a.path, kind: 'write', sha256: hash })
        continue
      }
      const replaceable = !exists || isOurs(a.path, env, rec)
      if (!replaceable) {
        results.push({ path: a.path, outcome: 'skipped', why: 'something else is already there' })
        continue
      }
      ensureDir(dirname(a.path), dirs, dryRun)
      if (!dryRun) {
        if (exists) removeFile(a.path)
        writeFileSync(a.path, a.content)
      }
      results.push({ path: a.path, outcome: exists ? 'updated' : 'created' })
      files.push({ path: a.path, kind: 'write', sha256: hash })
    }
  }

  if (!dryRun) {
    ensureDir(env.configDir, dirs, false)
    const manifest: Manifest = { version: 1, root: env.root, choices, files, dirs: [...dirs] }
    writeFileSync(manifestPath(env), JSON.stringify(manifest, null, 2) + '\n')
  }
  return results
}

export function uninstall(env: Env, opts: { dryRun?: boolean } = {}): Result[] {
  const prev = readManifest(env)
  const results: Result[] = []
  if (!prev) return results
  const sharedSettings = settingsPath({ REVIEWKIT_CONFIG_DIR: env.configDir })
  for (const f of prev.files) {
    if (f.path === sharedSettings || !lexists(f.path)) continue
    if (isOurs(f.path, env, f)) {
      if (!opts.dryRun) removeFile(f.path)
      results.push({ path: f.path, outcome: 'removed' })
    } else results.push({ path: f.path, outcome: 'skipped', why: 'changed since it was installed; left in place' })
  }
  if (!opts.dryRun) {
    rmSync(manifestPath(env), { force: true })
    // Deepest first, and only when empty: a folder someone else filled stays.
    for (const d of [...prev.dirs].sort((a, b) => b.length - a.length)) {
      try {
        if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d)
      } catch {
        // not empty or not ours to remove
      }
    }
  }
  return results
}

