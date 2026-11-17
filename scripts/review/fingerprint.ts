/**
 * One identity for a finding across runs of the same PR. `--since-last` ID
 * reuse (findings.ts), `compare` and the finding lifecycle (lifecycle.ts) all
 * match findings here, so they cannot disagree.
 *
 * A code finding's fingerprint is its rule, repository-relative path and
 * whitespace-normalized quote. A finding without a path (the scope finding) is
 * its rule and normalized evidence text. Line numbers are not part of it, so a
 * finding survives moved lines. They only break ties between findings that
 * share a fingerprint, such as one excerpt repeated in a file.
 */
import { createHash } from 'node:crypto'

export interface Fingerprintable {
  rule: string
  path?: string
  quote?: string
  evidence?: string | { text: string }
}

export interface Matchable extends Fingerprintable {
  findingId: string
  startLine?: number
  endLine?: number
}

export const normalizeText = (text?: string) => (text ?? '').trim().replace(/\s+/g, ' ')

const evidenceText = (evidence: Fingerprintable['evidence']) => typeof evidence === 'string' ? evidence : evidence?.text

export function fingerprint(finding: Fingerprintable & Partial<Matchable>): string {
  const key = finding.path
    ? [finding.rule, finding.path, normalizeText(finding.quote)]
    : [finding.rule, normalizeText(evidenceText(finding.evidence))]
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 32)
}

const sameRange = (a: Matchable, b: Matchable) => a.startLine === b.startLine && a.endLine === b.endLine

/**
 * Pair findings of an earlier run with findings of a later one.
 *
 * 1. A later finding that kept an earlier ID and fingerprint is the same finding.
 * 2. Otherwise findings sharing a fingerprint pair when exactly one on each side has the same line range.
 * 3. What is left pairs when a fingerprint has exactly one finding on each side (moved lines).
 *
 * Anything else stays unmatched: repeated quotes whose ranges both moved are ambiguous.
 * `matched` follows the order of `before`, `added` the order of `after`.
 */
export function matchFindings<B extends Matchable, A extends Matchable>(before: B[], after: A[]) {
  const prints = new Map<Matchable, string>([...before, ...after].map((f) => [f, fingerprint(f)]))
  const pairs = new Map<B, A>()
  const taken = new Set<A>()
  const pair = (b: B, a: A) => { pairs.set(b, a); taken.add(a) }
  const open = () => ({ b: before.filter((f) => !pairs.has(f)), a: after.filter((f) => !taken.has(f)) })

  for (const b of before) {
    const a = after.find((f) => !taken.has(f) && f.findingId === b.findingId && prints.get(f) === prints.get(b))
    if (a) pair(b, a)
  }
  let { b: left, a: right } = open()
  for (const b of left) {
    const same = (f: Matchable) => prints.get(f) === prints.get(b) && sameRange(f, b)
    const candidates = right.filter((f) => !taken.has(f) && same(f))
    if (candidates.length === 1 && left.filter(same).length === 1) pair(b, candidates[0])
  }
  ;({ b: left, a: right } = open())
  for (const b of left) {
    const same = (f: Matchable) => prints.get(f) === prints.get(b)
    const candidates = right.filter(same)
    if (candidates.length === 1 && left.filter(same).length === 1) pair(b, candidates[0])
  }
  return {
    matched: before.filter((b) => pairs.has(b)).map((b) => ({ before: b, after: pairs.get(b)! })),
    added: after.filter((a) => !taken.has(a)),
    removed: before.filter((b) => !pairs.has(b)),
  }
}
