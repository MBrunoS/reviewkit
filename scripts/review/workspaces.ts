import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { matchesPath } from './scope'
import { noInput } from './spawn'

export interface WorkspaceUnit {
  root: string
  name?: string
  dependencies: string[]
}

export interface WorkspaceMap {
  units: WorkspaceUnit[]
  rootPackage?: WorkspaceUnit
  overrides: RegExp[]
  unmatchedPatterns: string[]
}

/** The repository root is a unit too, including files outside any package. */
export const ROOT_UNIT = '.'

const MANIFEST = 'package.json'
const PNPM_WORKSPACE = 'pnpm-workspace.yaml'

export function workspaceFiles(root: string, revision?: string): string[] {
  const args = revision ? ['ls-tree', '-r', '-z', '--name-only', revision, '--'] : ['ls-files', '-z']
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: noInput(),
  }).split('\0').filter(Boolean)
}

function readManifest(root: string, file: string, revision?: string): string | undefined {
  try {
    if (revision) return execFileSync('git', ['show', `${revision}:${file}`], {
      cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: noInput(),
    })
    const path = join(root, file)
    if (lstatSync(path).isFile()) return readFileSync(path, 'utf8')
  } catch {
    // A missing or unreadable manifest contributes no workspace metadata.
  }
}

interface PackageManifest {
  name?: unknown
  dependencies?: unknown
  devDependencies?: unknown
  workspaces?: unknown
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readPackage(root: string, file: string, revision?: string): PackageManifest | undefined {
  const text = readManifest(root, file, revision)
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    if (record(value)) return value
  } catch {
    // Malformed manifests may occur in a proposed change.
  }
}

function packageUnit(root: string, manifest?: PackageManifest): WorkspaceUnit {
  const names = (value: unknown) => record(value) ? Object.keys(value) : []
  return {
    root,
    name: typeof manifest?.name === 'string' ? manifest.name : undefined,
    dependencies: [...new Set([...names(manifest?.dependencies), ...names(manifest?.devDependencies)])].sort(),
  }
}

function npmPatterns(workspaces: unknown): string[] {
  const value = record(workspaces) ? workspaces.packages : workspaces
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** pnpm's packages list uses string globs. Read its block and inline list forms. */
function pnpmPatterns(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const key = /^ *(?:packages|"packages"|'packages')\s*:\s*/
  const start = lines.findIndex((line) => key.test(line))
  if (start < 0) return []

  // Keep quotes until after tokenization, so e.g. 'apps/{web,api}' is one entry.
  const scalar = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,[\]\r\n]+/y
  const string = (text: string): string => {
    if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
    if (text.startsWith('"')) {
      try { return JSON.parse(text) } catch { return '' }
    }
    return text.replace(/\s+#.*$/, '').trim()
  }

  const tail = lines[start].replace(key, '')
  if (tail.startsWith('[')) {
    const body = [tail.slice(1), ...lines.slice(start + 1)].join('\n')
    const patterns: string[] = []
    let offset = 0
    while (offset < body.length) {
      const trivia = /^(?:\s|,|#[^\n]*)*/.exec(body.slice(offset))?.[0] ?? ''
      offset += trivia.length
      if (body[offset] === ']') return patterns
      scalar.lastIndex = offset
      const item = scalar.exec(body)
      if (!item) break
      const pattern = string(item[0])
      if (pattern) patterns.push(pattern)
      offset = scalar.lastIndex
    }
    return []
  }
  if (tail && !tail.startsWith('#')) return []
  const patterns: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^\s*(?:#|$)/.test(line)) continue
    const entry = /^\s*-\s+(.+)/.exec(line)
    if (!entry) break
    scalar.lastIndex = 0
    const value = entry[1].trim()
    const item = value.startsWith('"') || value.startsWith("'") ? scalar.exec(value)?.[0] ?? '' : value
    const pattern = string(item)
    if (pattern) patterns.push(pattern)
  }
  return patterns
}

export function discoverWorkspaces(
  root: string,
  paths: readonly string[],
  unitPatterns: readonly string[] = [],
  revision?: string,
): WorkspaceMap {
  const rootManifest = paths.includes(MANIFEST) ? readPackage(root, MANIFEST, revision) : undefined
  const pnpm = paths.includes(PNPM_WORKSPACE) ? readManifest(root, PNPM_WORKSPACE, revision) : undefined
  const patterns = pnpm === undefined ? npmPatterns(rootManifest?.workspaces) : pnpmPatterns(pnpm)
  const includes = patterns.filter((pattern) => !pattern.startsWith('!'))
  const excludes = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1))
  const matches = (path: string, globs: string[]) => globs.some((glob) => matchesPath(path, glob.replace(/^\.\//, '').replace(/\/$/, '')))
  const units: WorkspaceUnit[] = []
  if (includes.length) for (const file of new Set(paths)) {
    const path = posix.dirname(file)
    if (posix.basename(file) !== MANIFEST || path === ROOT_UNIT) continue
    if (path.split('/').includes('node_modules') || !matches(path, includes) || matches(path, excludes)) continue
    units.push(packageUnit(path, readPackage(root, file, revision)))
  }
  units.sort((a, b) => b.root.length - a.root.length || a.root.localeCompare(b.root))
  const overrides = unitPatterns.map((pattern) => new RegExp(pattern))
  return {
    units,
    rootPackage: rootManifest ? packageUnit(ROOT_UNIT, rootManifest) : undefined,
    overrides,
    unmatchedPatterns: unitPatterns.filter((_, i) => !paths.some((file) => overrides[i].test(file))),
  }
}

/** Use the deepest enclosing workspace package, including for nested workspaces. */
export function workspacePackage(path: string, map: WorkspaceMap): WorkspaceUnit | undefined {
  return map.units.find(({ root }) => path.startsWith(`${root}/`))
}

/** A configured unit overrides the detected root for any path its regex matches. */
export function workspaceUnit(path: string, map: WorkspaceMap): string {
  const override = map.overrides.find((pattern) => pattern.test(path))
  return override ? `/${override.source}/` : workspacePackage(path, map)?.root ?? ROOT_UNIT
}
