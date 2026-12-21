/**
 * Which PR of a stack a finding is on (`reviewkit run start --stack`). A stack
 * is reviewed as one change, so a finding says where it is in the code; this
 * names the PR whose change put it there: the PR that added the finding's
 * lines (`git blame` at the reviewed head), the one that owns most of them.
 * Each PR owns the commits it added on top of the PR below it, recorded when
 * the run started (RunConfig.stack), so this needs no PR head to still exist.
 * Lines that were there before the stack, or that blame can't read, belong to
 * no PR.
 *
 * Read-only git, run in the checkout: the same answer every time for the same
 * heads, so a finding keeps its PR when the review is rendered again.
 */
import { git } from './proc'
import type { RunConfig } from './run-records'

export type StackShape = NonNullable<RunConfig['stack']>

/** `git blame --line-porcelain`'s commit of each line: the 40-hex id that starts each line's header. */
export function blamedCommits(porcelain: string): string[] {
  return porcelain.split('\n').flatMap((line) => /^([0-9a-f]{40}) \d+ \d+/.exec(line)?.[1] ?? [])
}

/** The one with the most votes, the lowest PR in the stack winning a tie; undefined with no votes. */
export function mostVotes(votes: number[]): number | undefined {
  const counts = new Map<number, number>()
  for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1)
  let best: number | undefined
  for (const [index, count] of [...counts].sort((a, b) => a[0] - b[0])) if (best === undefined || count > counts.get(best)!) best = index
  return best
}

export interface StackGit {
  blame(head: string, path: string, startLine: number, endLine: number): string[]
}

/** Git, from `cwd`. */
export const stackGit = (cwd: string): StackGit => ({
  blame: (head, path, startLine, endLine) =>
    blamedCommits(git(['blame', '--line-porcelain', '-L', `${startLine},${endLine}`, head, '--', path], { cwd, trim: false, stderr: 'ignore' })),
})

/** The PR of `stack` a finding at `path:startLine-endLine` is on, or undefined. */
export function stackPrOf(stack: StackShape, finding: { path: string; startLine: number; endLine: number }, sh: StackGit): number | undefined {
  if (!stack.length) return undefined
  const owner = new Map<string, number>()
  stack.forEach((pr, index) => { for (const commit of pr.commits) if (!owner.has(commit)) owner.set(commit, index) })
  try {
    const votes = sh.blame(stack[stack.length - 1].head, finding.path, finding.startLine, finding.endLine).flatMap((commit) => owner.get(commit) ?? [])
    const index = mostVotes(votes)
    return index === undefined ? undefined : stack[index].number
  } catch {
    // A file or lines blame can't read at that head: no PR to name.
    return undefined
  }
}
