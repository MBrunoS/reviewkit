// What the start wizard lists to review, and picking from those lists: a PR, one commit, or a range marked with space.
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App } from '../../../scripts/tui/app'
import type { Starter } from '../../../scripts/tui/start-preview'
import { age, parseLog, parsePrs, parseStatus, readTargets, type Targets } from '../../../scripts/tui/targets'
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

describe('picking what to review', () => {
  const TARGETS: Targets = {
    branch: 'task', base: 'origin/main', uncommitted: 0, staged: 0,
    prs: [
      { number: 42, title: 'Polish: oauth paths', author: 'me', age: '2h', additions: 412, deletions: 88, draft: false, here: true },
      { number: 41, title: 'Docs: architecture', author: 'dana', age: '1d', additions: 96, deletions: 40, draft: false, here: false },
    ],
    commits: [
      { sha: 'aaa1111', subject: 'List tasks', age: '1h', ahead: true },
      { sha: 'bbb2222', subject: 'Save tasks', age: '2h', ahead: true },
      { sha: 'ccc3333', subject: 'Initial', age: '3d', ahead: false },
    ],
  }
  function open(copied: string[] = []) {
    // A preview that never answers: these steps don't wait for it.
    const starter: Starter = { runsApp: () => false, preview: () => new Promise(() => {}), start: () => new Promise(() => {}), targets: async () => TARGETS }
    const { source } = fixtureSource([])
    const app = render(<App source={source} starter={starter} start size={{ columns: 100, rows: 30 }} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
    return { app, frame, press }
  }
  const command = (frame: string) => paneLines(frame).join('')

  it('offers a PR, commits or uncommitted work, greying out uncommitted work when nothing changed', async () => {
    const { app, frame, press } = open()
    await settle()
    expect(frame()).toMatch(/A pull request\s+2 open · #42 is this branch/)
    expect(frame()).toMatch(/Commits\s+2 ahead of origin\/main/)
    expect(frame()).toMatch(/Uncommitted work\s+unavailable/)
    const prs = await press(KEY.enter)
    expect(prs).toContain('#42  Polish: oauth paths')
    expect(prs).toContain('this branch · me · 2h · +412 −88')
    expect(prs).toContain('Another PR, by number')
    // / filters the list.
    expect(await press('/', 'd', 'o', 'c', 's', KEY.enter)).not.toContain('#42')
    await press(KEY.escape)
    // The command shows on v before the confirm step.
    expect(command(await press(KEY.enter, 'v'))).toMatch(/\$ reviewkit run start 42(?!\d)/)
    app.unmount()
  })

  it('copies the command with c once there is a target, shows it whole with v, and c is text in a filter', async () => {
    const copied: string[] = []
    const { app, frame, press } = open(copied)
    await settle()
    // No target yet: nothing to copy, and the status bar doesn't offer it.
    expect(frame()).not.toContain('c copy')
    expect(await press('c')).toContain('Nothing to copy yet')
    expect(copied).toEqual([])
    // In the PR filter, c is a letter.
    await press(KEY.enter, '/', 'c')
    expect(copied).toEqual([])
    expect(frame()).toContain('/ c')
    await press(KEY.escape, 'k', KEY.enter)
    // A target: c copies the command exactly as it runs, without the prompt.
    expect(frame()).toContain('c copy command')
    expect(await press('c')).toContain('copied the command')
    expect(copied).toEqual(['reviewkit run start 42\n'])
    // v shows it whole; c still copies there, and v goes back.
    expect(command(await press('v'))).toMatch(/\$ reviewkit run start 42(?!\d)/)
    await press('c')
    expect(copied).toHaveLength(2)
    expect(await press('v')).toContain('Code review, or QA?')
    // The palette's entries run the same code.
    await press('\u0010', ...'copy the command'.split(''), KEY.enter)
    expect(copied).toHaveLength(3)
    app.unmount()
  })

  it('takes one commit with enter, and a range marked with space', async () => {
    const { app, press } = open()
    await settle()
    const commits = await press('j', KEY.enter)
    expect(commits).toContain('The whole branch: origin/main..HEAD')
    expect(commits).toMatch(/ccc3333  Initial\s+on origin\/main · 3d/)
    // One commit.
    expect(command(await press('j', 'j', KEY.enter, 'v'))).toContain('$ reviewkit run start --commit bbb2222')
    // Back, then a range: mark the newer end, enter on the older one.
    await press('v', KEY.escape)
    await press('j', ' ')
    // The older end's parent to the newer end; quoted, as a shell reads ~.
    expect(command(await press('j', KEY.enter, 'v'))).toContain("$ reviewkit run start --range 'bbb2222~1..aaa1111'")
    app.unmount()
  })
})
