import { dirname } from 'node:path'

/** Cap payload text; fixed identity headers and cut notices sit outside the allowance. */
export function capContext(text: string, limit: number): { text: string; omitted: number } {
  if (text.length <= limit) return { text, omitted: 0 }
  const kept = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
  const omitted = text.length - kept.length
  return { text: `${kept}\n\n> Context cut: ${omitted} characters omitted (limit ${limit}). Inspect the pinned source for omitted context.\n`, omitted }
}

export interface CallerCandidate { name: string; path: string; caller: string }

/** Prefer changed callers, then callers sharing the defining file's directory. */
export function rankCallers(candidates: CallerCandidate[], changed: string[]): CallerCandidate[] {
  const changedPaths = new Set(changed)
  const score = (c: CallerCandidate) => (changedPaths.has(c.caller) ? 2 : 0) + (dirname(c.caller) === dirname(c.path) ? 1 : 0)
  return [...candidates].sort((a, b) => score(b) - score(a) || a.caller.localeCompare(b.caller) || a.path.localeCompare(b.path) || a.name.localeCompare(b.name))
}
