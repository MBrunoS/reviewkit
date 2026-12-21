/**
 * Which PR of a stack a finding is on (`reviewkit run start --stack`). A stack
 * is reviewed as one change, so a finding says where it is in the code; this
 * names the PR whose change put it there: the PR that added the finding's
 * lines (`git blame` at the reviewed head), the one that owns most of them.
 * Lines no PR of the stack touched fall back to the topmost PR that changed
 * the finding's file, and to nothing when none did.
 *
 * Read-only git, run in the checkout: the same answer every time for the same
 * heads, so a finding keeps its PR when the review is rendered again.
 */
import { git, gitOk } from './proc'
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
  isAncestor(commit: string, of: string): boolean
  changedFiles(parent: string, head: string): string[]
}

/** Git, from `cwd`. */
export const stackGit = (cwd: string): StackGit => ({
  blame: (head, path, startLine, endLine) =>
    blamedCommits(git(['blame', '--line-porcelain', '-L', `${startLine},${endLine}`, head, '--', path], { cwd, trim: false, stderr: 'ignore' })),
  isAncestor: (commit, of) => gitOk(['merge-base', '--is-ancestor', commit, of], { cwd }),
  changedFiles: (parent, head) => git(['diff', '--name-only', '--no-renames', '-z', parent, head], { cwd, trim: false }).split('\0').filter(Boolean),
})

/** The PR of `stack` a finding at `path:startLine-endLine` is on, or undefined. */
export function stackPrOf(stack: StackShape, finding: { path: string; startLine: number; endLine: number }, sh: StackGit): number | undefined {
  if (!stack.length) return undefined
  const base = stack[0].parent
  const owner = new Map<string, number | null>()
  const ownerOf = (commit: string): number | null => {
    let found = owner.get(commit)
    if (found === undefined) {
      // The first PR, from the bottom, that has the commit: the one that added it.
      const index = sh.isAncestor(commit, base) ? -1 : stack.findIndex((pr) => sh.isAncestor(commit, pr.head))
      found = index < 0 ? null : index
      owner.set(commit, found)
    }
    return found
  }
  const top = stack[stack.length - 1]
  try {
    const votes = sh.blame(top.head, finding.path, finding.startLine, finding.endLine).flatMap((commit) => ownerOf(commit) ?? [])
    const index = mostVotes(votes)
    if (index !== undefined) return stack[index].number
  } catch {
    // A file or lines blame can't read at that head: use the file's PRs.
  }
  try {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (sh.changedFiles(stack[i].parent, stack[i].head).includes(finding.path)) return stack[i].number
    }
  } catch {
    // Nothing to say about it.
  }
  return undefined
}
