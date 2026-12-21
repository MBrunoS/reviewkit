/**
 * What a review run looks at: a pull request, one commit, a commit range, a
 * stack of pull requests, or uncommitted work (#57, #58). Each target has a key, which names its folder
 * (`.review/<key>/`) and its git ref (`refs/review/<key>`):
 *
 *   pr-42                            pull request #42
 *   commit-<sha12>                   one commit, against its first parent
 *   range-<base12>-<head12>          the commits in head that base lacks
 *   stack-<base12>-<head12>          a stack of PRs, from the default branch to the top PR
 *   uncommitted-<snapshot12>         a snapshot of the working tree, against HEAD
 *
 * PR runs keep their `<pr>-<seq>` ids. Other runs are `<key>-<seq>`.
 */
export type TargetKind = 'pr' | 'commit' | 'range' | 'stack' | 'uncommitted'

const SHA12 = '[0-9a-f]{12}'
/**
 * Regex source for the keys that aren't a PR's, for patterns elsewhere that
 * match a key inside other text. Each spells its own PR part: a key is
 * `pr-<n>`, a run id stem is the bare number.
 */
export const NON_PR_KEY = `commit-${SHA12}|range-${SHA12}-${SHA12}|stack-${SHA12}-${SHA12}|uncommitted-${SHA12}`
const KEY = `pr-[1-9]\\d*|${NON_PR_KEY}`
const TARGET_KEY = new RegExp(`^(?:${KEY})$`)

export const prKey = (pr: number) => `pr-${pr}`
export const isTargetKey = (key: string) => TARGET_KEY.test(key)

/** The PR number a key names, if it names one. */
export function prOf(key: string): number | undefined {
  const m = /^pr-([1-9]\d*)$/.exec(key)
  return m ? Number(m[1]) : undefined
}

export function kindOf(key: string): TargetKind {
  return key.slice(0, key.indexOf('-')) as TargetKind
}

export const isPrTarget = (key: string) => kindOf(key) === 'pr'

/** Why an uncommitted review has no revert check (#58). */
export const UNCOMMITTED_REVERT = 'uncommitted work has no commit of its own to revert'

export const short = (sha: string) => sha.slice(0, 12)

export function commitKey(head: string): string {
  return `commit-${short(head)}`
}

export function rangeKey(base: string, head: string): string {
  return `range-${short(base)}-${short(head)}`
}

export function stackKey(base: string, head: string): string {
  return `stack-${short(base)}-${short(head)}`
}

export function uncommittedKey(snapshot: string): string {
  return `uncommitted-${short(snapshot)}`
}

/** How people read a target: "PR #42", "commit 0123456789ab", … */
export function describeTarget(key: string): string {
  const pr = prOf(key)
  if (pr !== undefined) return `PR #${pr}`
  const [kind, ...shas] = key.split('-')
  if (kind === 'range') return `range ${shas[0]}..${shas[1]}`
  if (kind === 'stack') return `stack ${shas[0]}..${shas[1]}`
  if (kind === 'uncommitted') return `uncommitted changes (snapshot ${shas[0]})`
  return `commit ${shas[0]}`
}

/** A run's id: `<pr>-<seq>` for a PR, `<key>-<seq>` otherwise. */
export const runIdOf = (key: string, seq: number) => `${prOf(key) ?? key}-${seq}`

export function parseRunIdOf(id: string): { target: string; pr?: number; seq: number } | null {
  const m = new RegExp(`^(?:([1-9]\\d*)|(${KEY}))-([1-9]\\d*)$`).exec(id)
  if (!m || m[2]?.startsWith('pr-')) return null
  const seq = Number(m[3])
  return m[1] !== undefined ? { target: prKey(Number(m[1])), pr: Number(m[1]), seq } : { target: m[2], seq }
}
