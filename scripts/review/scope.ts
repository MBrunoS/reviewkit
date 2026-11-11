import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { markdownHeadings } from './markdown'

export interface Scope {
  expectedPaths: string[]
  outsidePaths: string[]
}

export const SCOPE_RULE = 'scope:expected-paths'
export const SCOPE_UNKNOWN = 'Scope could not be checked because there was no unambiguous expected path list.'

export function pathPattern(pattern: string): boolean {
  return !/[\\\x00-\x1f]/.test(pattern) && !pattern.startsWith('!') &&
    pattern.replace(/\/$/, '').split('/').every((part) => part && part !== '.' && part !== '..')
}

export function matchesPath(path: string, pattern: string): boolean {
  return pattern.endsWith('/') ? path.startsWith(pattern) : path === pattern || posix.matchesGlob(path, pattern)
}

function expectedPaths(markdown: string): string[] | undefined {
  const lines = markdown.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
  const headings = markdownHeadings(lines)
  const sections = headings.filter(({ title }) => title.toLowerCase() === 'expected paths')
  if (!sections.length) return undefined
  if (sections.length > 1) return []
  const [{ index, level }] = sections
  const end = headings.find((heading) => heading.index > index && heading.level <= level)?.index
  const list = lines.slice(index + 1, end).filter((line) => line.trim())
  const paths = list.map((line) => /^ {0,3}[-*+]\s+(?:`([^`]+)`|(\S+))\s*$/.exec(line))
    .map((match) => match?.[1] ?? match?.[2] ?? '')
  return paths.every(pathPattern) ? [...new Set(paths)] : []
}

/** An explicit PR section wins. Multiple linked issues must agree on their path lists. */
export function scopeFromIntent(prBody: string, issueBodies: string[]): string[] {
  const explicit = expectedPaths(prBody)
  if (explicit !== undefined) return explicit
  const lists = issueBodies.map(expectedPaths).filter((paths) => paths !== undefined)
  const [first] = lists
  return first && lists.every((paths) => paths.length === first.length && paths.every((path) => first.includes(path))) ? first : []
}

export function assessScope(changedPaths: string[], expected: string[]): Scope | undefined {
  if (!expected.length) return undefined
  return {
    expectedPaths: expected,
    outsidePaths: [...new Set(changedPaths)].filter((path) => !expected.some((pattern) => matchesPath(path, pattern))).sort(),
  }
}

export function scopeFinding(scope: Scope | null | undefined, repository: string, pr: number, origin: string) {
  if (!scope?.outsidePaths.length) return undefined
  const hash = createHash('sha256').update(JSON.stringify([SCOPE_RULE, origin, repository.toLowerCase(), pr])).digest('hex')
  return {
    findingId: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`,
    category: 'Should fix' as const,
    risk: 'M' as const,
    rule: SCOPE_RULE,
    evidence: { kind: 'proof' as const, text: `Changed paths outside the expected scope: ${scope.outsidePaths.map((path) => JSON.stringify(path)).join(', ')}` },
  }
}
