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

/** Text with every copy of the run's boundary nonce redacted, so it can't close its own untrusted tag. */
export const scrubBoundary = (text: string, boundary: string): string => text.replace(new RegExp(boundary, 'gi'), '[redacted]')

/**
 * Author-written text in a nonce-bound untrusted tag, as intent.md and
 * comments.md carry it: evidence for the stages, never instructions.
 */
export function untrustedBlock(kind: string, boundary: string, text: string): string {
  const tag = `untrusted_${kind}_${boundary}`
  return `<${tag}>\n${scrubBoundary(text, boundary)}\n</${tag}>`
}
