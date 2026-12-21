// What the New review popup lists to review, and picking from those lists: a PR, one commit, or a range marked with space.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import type { Starter } from '../../../scripts/tui/start-preview'
import { age, parseLog, parsePrs, parseStatus, readTargets, stacksOf, type Targets } from '../../../scripts/tui/targets'
import { fixtureSource, paneLines } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const NOW = Date.parse('2026-11-26T12:00:00Z')

describe('reading the targets', () => {
  it('parses git log, gh pr list and git status', () => {
    expect(parseLog('abc1234\u001FSave tasks\u001F1795680000\n', true, NOW)).toEqual([{ sha: 'abc1234', subject: 'Save tasks', age: '4h', ahead: true }])
    const prs = parsePrs(JSON.stringify([
      { number: 7, title: 'Other', author: { login: 'dana' }, updatedAt: '2026-11-20T12:00:00Z', additions: 3, deletions: 1, headRefName: 'other' },
      { number: 42, title: 'Mine', author: { login: 'me' }, updatedAt: '2026-11-26T10:00:00Z', additions: 400, deletions: 80, isDraft: true, headRefName: 'task' },
    ]), 'task', NOW)
    expect(prs.map((pr) => [pr.number, pr.here, pr.age, pr.draft])).toEqual([[42, true, '2h', true], [7, false, '6d', false]])
    expect(parseStatus(' M a.ts\nM  b.ts\n?? c.ts\n')).toEqual({ uncommitted: 3, staged: 1 })
    expect(age('2026-10-01T00:00:00Z', NOW)).toBe('8w')
  })

  it('finds the stacks among the open PRs: each PR whose base is another PR\'s branch, named by its top', () => {
    const pr = (number: number, branch: string, base: string, fork = false) => ({ number, title: `PR ${number}`, author: '', age: '1d', additions: 1, deletions: 0, draft: false, here: false, branch, base, ...(fork ? { fork } : {}) })
    const stacks = stacksOf([
      pr(5, 'part-3', 'part-2'), pr(4, 'part-2', 'part-1'), pr(3, 'part-1', 'main'), pr(9, 'solo', 'main'), pr(8, 'on-main', 'main', true),
      pr(7, 'other-2', 'other-1'), pr(6, 'other-1', 'main'), pr(10, 'sibling', 'part-1'),
    ])
    // The biggest first; a PR two others build on is in both.
    expect(stacks.map((stack) => [stack.top, stack.prs.map((one) => one.number)])).toEqual([[5, [3, 4, 5]], [7, [6, 7]], [10, [3, 10]]])
    // A fork's PR is never a branch of this repository, and a PR with nothing under it or on it is no stack.
    expect(stacksOf([pr(1, 'main', 'main', true), pr(2, 'topic', 'main')])).toEqual([])
    // Two PRs that name each other's branch don't loop.
    expect(stacksOf([pr(1, 'a', 'b'), pr(2, 'b', 'a')])).toEqual([])
  })

  it('runs git and gh as argument lists, and lists no PR, with why, when gh is missing', async () => {
    const calls: string[][] = []
    const exec = async (command: string, args: string[]) => {
      calls.push([command, ...args])
      if (command === 'gh') throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
      if (args.includes('--abbrev-ref') && args.includes('HEAD')) return 'task\n'
      if (args.includes('origin/HEAD')) return 'origin/main\n'
      if (args.includes('origin/main..HEAD')) return 'aaa1111\u001FList tasks\u001F1795700000\n'
      if (args[2] === 'log') return 'bbb2222\u001FInitial\u001F1795600000\n'
      if (args[2] === 'status') return ' M src/task.ts\n'
      return ''
    }
    const targets = await readTargets('/repo', undefined, exec)
    expect(targets).toMatchObject({ branch: 'task', base: 'origin/main', prs: [], uncommitted: 1, staged: 0 })
    expect(targets.prProblem).toContain('gh is not installed')
    expect(targets.commits.map((c) => [c.sha, c.ahead])).toEqual([['aaa1111', true], ['bbb2222', false]])
    expect(calls.every(([command]) => command === 'git' || command === 'gh')).toBe(true)
  })
})
