import { blamedCommits, mostVotes, stackPrOf, type StackGit, type StackShape } from '../../../scripts/review/stack-findings'
import { findingKind } from '../../../scripts/review/finding-text'
import { stackSubject } from '../../../scripts/tui/source'
import { stackOf } from '../../../scripts/review/start-target'
import { stackKey, describeTarget, kindOf } from '../../../scripts/review/target'

const sha = (n: number) => String(n).padStart(40, '0')
const [BASE, ONE, TWO, THREE] = [sha(1), sha(2), sha(3), sha(4)]
/** Three PRs, each adding one commit on the one below. */
const STACK: StackShape = [
  { number: 10, head: ONE, parent: BASE },
  { number: 11, head: TWO, parent: ONE },
  { number: 12, head: THREE, parent: TWO },
]
/** A repository where the commits are a line: each is an ancestor of the ones after it. */
const line = [BASE, ONE, TWO, THREE]
const git = (blame: Record<string, string[]>, changed: Record<string, string[]> = {}): StackGit => ({
  blame: (_head, path, start, end) => {
    const found = blame[`${path}:${start}-${end}`]
    if (!found) throw new Error('no such lines')
    return found
  },
  isAncestor: (commit, of) => line.indexOf(commit) <= line.indexOf(of),
  changedFiles: (_parent, head) => changed[head] ?? [],
})

describe('which PR of a stack a finding is on', () => {
  it('reads the commit of each blamed line from git blame --line-porcelain', () => {
    const porcelain = [`${TWO} 4 4 2`, 'author A', 'summary x', 'filename f.ts', '\tline one', `${THREE} 5 5`, 'author B', '\tline two'].join('\n')
    expect(blamedCommits(porcelain)).toEqual([TWO, THREE])
    expect(blamedCommits('')).toEqual([])
  })

  it('picks the most blamed, the lowest PR in a tie', () => {
    expect(mostVotes([1, 2, 2])).toBe(2)
    expect(mostVotes([2, 1])).toBe(1)
    expect(mostVotes([])).toBeUndefined()
  })

  it('names the PR that added the lines, the one with most of them', () => {
    const at = { path: 'a.ts', startLine: 1, endLine: 3 }
    expect(stackPrOf(STACK, at, git({ 'a.ts:1-3': [TWO, TWO, THREE] }))).toBe(11)
    expect(stackPrOf(STACK, at, git({ 'a.ts:1-3': [ONE] }))).toBe(10)
    expect(stackPrOf(STACK, at, git({ 'a.ts:1-3': [THREE, THREE, ONE] }))).toBe(12)
  })

  it('falls back to the topmost PR that changed the file when its lines are older than the stack, or cannot be blamed', () => {
    const at = { path: 'a.ts', startLine: 1, endLine: 3 }
    const changed = { [ONE]: ['a.ts'], [TWO]: ['a.ts', 'b.ts'], [THREE]: ['c.ts'] }
    expect(stackPrOf(STACK, at, git({ 'a.ts:1-3': [BASE] }, changed))).toBe(11)
    expect(stackPrOf(STACK, at, git({}, changed))).toBe(11)
    expect(stackPrOf(STACK, { ...at, path: 'z.ts' }, git({ 'z.ts:1-3': [BASE] }, changed))).toBeUndefined()
    expect(stackPrOf([], at, git({}))).toBeUndefined()
  })
})

describe('naming a stack', () => {
  it('puts the PR after the category and risk of a finding', () => {
    expect(findingKind({ category: 'Should fix', risk: 'H' })).toBe('Should fix · high risk')
    expect(findingKind({ category: 'Should fix', risk: 'H', pullRequest: 12 })).toBe('Should fix · high risk · PR #12')
  })

  it('keys a stack like a range, and names it by its ends', () => {
    expect(stackKey(BASE, THREE)).toBe(`stack-${BASE.slice(0, 12)}-${THREE.slice(0, 12)}`)
    expect(kindOf(stackKey(BASE, THREE))).toBe('stack')
    expect(describeTarget(stackKey(BASE, THREE))).toBe(`stack ${BASE.slice(0, 12)}..${THREE.slice(0, 12)}`)
  })

  it("shows a stack run by its PRs, bottom to top", () => {
    const target = stackKey(BASE, THREE)
    expect(stackSubject({ target, config: { stack: STACK } as never })).toBe('Stack #10 → #11 → #12')
    const more = [...STACK, { number: 13, head: sha(5), parent: THREE }]
    expect(stackSubject({ target, config: { stack: more } as never })).toBe('Stack #10 … #13 (4 PRs)')
    expect(stackSubject({ target: 'pr-7', config: { stack: STACK } as never })).toBeUndefined()
    expect(stackSubject({ target, config: undefined })).toBeUndefined()
  })

  it('finds the PRs under a PR by their branches, ignoring forks, and refuses a PR that is not open', () => {
    const pr = (number: number, headRefName: string, baseRefName: string, isCrossRepository = false) =>
      ({ number, headRefName, baseRefName, isCrossRepository, url: '', title: '', body: '', headRefOid: sha(number), isDraft: false, author: { login: 'a' } })
    const open = [pr(3, 'c', 'b'), pr(2, 'b', 'a'), pr(1, 'a', 'main'), pr(4, 'main', 'main', true), pr(5, 'd', 'main')]
    expect(stackOf(3, open).map((one) => one.number)).toEqual([1, 2, 3])
    expect(stackOf(5, open).map((one) => one.number)).toEqual([5])
    expect(() => stackOf(9, open)).toThrow('PR #9 is not an open PR')
  })
})
