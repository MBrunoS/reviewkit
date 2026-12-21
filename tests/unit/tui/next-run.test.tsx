// The new TUI's fourth stage (the walkthrough): the New review popup, the running screen with its run commands,
// and `h` on Test (prepare to test by hand).
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { typedTarget } from '../../../scripts/tui/next/start'
import { cardOf } from '../../../scripts/tui/next/model'
import { memoryQueue } from '../../../scripts/tui/next/queue'
import type { RunProgress } from '../../../scripts/tui/progress'
import type { Stage } from '../../../scripts/review/runs'
import type { StartPreview, Starter } from '../../../scripts/tui/start-preview'
import type { PlanLoad, ReviewSource, RunSummary } from '../../../scripts/tui/source'
import type { Targets } from '../../../scripts/tui/targets'
import { codeReview, fixtureSource, qaReview } from './fixtures'

const KEY = { enter: '\r', escape: '\u001B', tab: '\t', shiftTab: '\u001B[Z', down: '\u001B[B', up: '\u001B[A', left: '\u001B[D', right: '\u001B[C' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
const STAGES: Stage[] = ['plan', 'explain', 'audit', 'execute', 'nearby', 'report', 'handoff', 'finish']

/** A run still going, as the source summarises it. */
const going = (over: Partial<RunSummary> = {}): RunSummary => ({
  id: '9-1', state: 'active', subject: 'PR #9', pr: 9, target: 'pr-9', level: 'standard', codeFindings: true,
  createdAt: '2026-11-20T09:40:00.000Z', finishedAt: null, findings: 0, head: 'abc1234', ...over,
})

/** A progress read: `done` stages finished, the next one running (unless `idle`). */
function progressOf(run: RunSummary, done: number, over: Partial<RunProgress> = {}): RunProgress {
  return {
    run, state: run.state, mode: 'interactive', activity: 'analyzing', createdAt: run.createdAt, finishedAt: run.finishedAt,
    stages: STAGES.map((stage, i) => ({ stage, state: i < done ? 'done' : i === done ? 'running' : 'pending', waitingOn: [], ready: false, startedAt: '2026-11-20T09:41:00.000Z', ...(i < done ? { endedAt: '2026-11-20T09:42:00.000Z' } : {}) })),
    budget: { tokens: 400_000, used: 120_000, measured: false, recorded: 120_000, state: 'within', decision: null, checkpoint: false, optionalPending: [] },
    revert: { state: 'waiting', text: 'starts after the audit' },
    ...over,
  }
}

const PR_21 = { number: 21, title: 'Add the export button', author: 'ana', age: '1d', additions: 30, deletions: 4, draft: false, here: false }
const TARGETS: Targets = { branch: 'feature', base: 'origin/main', prs: [PR_21], commits: [], uncommitted: 0, staged: 0 }
/** What `run start` with no target picks: this branch's range; a chosen target gets its own preview. */
const FOUND: StartPreview = { target: { kind: 'range', range: 'origin/main..HEAD' }, label: 'origin/main..HEAD', notes: [], change: { files: 2, lines: 10, excluded: 0 }, route: { level: 'standard', reason: 'a small change', risk: false }, estimates: [] }
const PREVIEW = (label = 'PR #21'): StartPreview => ({
  target: { kind: 'pr', pr: 21 }, label, notes: [], change: { files: 3, lines: 34, excluded: 0 },
  route: { level: 'standard', reason: 'a medium change', risk: false }, estimates: [],
})

interface Opened { app: ReturnType<typeof render>; frame: () => string; press: (...keys: string[]) => Promise<string>; source: ReviewSource; calls: { start: string[][]; drive: { id: string; options?: unknown }[]; acted: { id: string; command: string }[]; handoffs: { id: string; options?: unknown }[]; allowed: number; notified: string[]; copied: string[]; launched: { host: string; prompt: string; cwd: string }[] }; state: { run: RunSummary; progress: RunProgress } }

function open(size: Size, { starter, question, load, runs = [{ id: '9-1', review: codeReview(), state: 'active' }], run = going(), done = 2, progressOver, drive, initial, noActive, agentPrompt, release, agents, measure }: {
  starter?: Starter | null
  question?: string | (() => string)
  load?: PlanLoad
  runs?: Parameters<typeof fixtureSource>[0]
  run?: RunSummary
  done?: number
  progressOver?: Partial<RunProgress>
  drive?: RunSummary['drive']
  initial?: number
  noActive?: boolean
  /** What `agentPrompt` does; null leaves the source without one (no installation). */
  agentPrompt?: ReviewSource['agentPrompt'] | null
  release?: () => Promise<string | undefined>
  agents?: { hosts: string[] }
  /** What the host logs measure to (the running screen asks for it); the default measures nothing. */
  measure?: ReviewSource['measure']
} = {}): Opened {
  const fixture = fixtureSource(runs)
  const calls: Opened['calls'] = { start: [], drive: [], acted: [], handoffs: [], allowed: 0, notified: [], copied: [], launched: [] }
  const state = { run: { ...run, ...(drive ? { drive } : {}) }, progress: undefined as unknown as RunProgress }
  state.progress = progressOf(state.run, done, progressOver)
  const source = fixture.source
  source.active = () => (noActive || state.run.state === 'finished' ? [] : [state.run])
  if (measure) source.measure = measure
  source.progress = (id, measured) => {
    if (id === state.run.id) return { ...state.progress, run: state.run, ...(measured !== undefined && measured !== null ? { budget: { ...state.progress.budget, used: measured, measured: true } } : {}) }
    const other = fixture.source.targets().flatMap((t) => t.runs).find((r) => r.id === id)
    if (other) return progressOf(other, other.state === 'finished' ? STAGES.length : 1)
    throw new Error(`no run ${id}`)
  }
  source.drive = async (id, options) => { calls.drive.push({ id, options }); return 'running' }
  source.act = async (id, command) => { calls.acted.push({ id, command }); return [`run ${id}: ${command === 'cancel' ? 'cancelled' : 'finished'}`] }
  const handoff = source.handoff!.bind(source)
  source.handoff = async (id, options) => { calls.handoffs.push({ id, options }); return handoff(id, options) }
  if (question) source.prCodeQuestion = typeof question === 'function' ? question : () => question
  source.allowPrCode = () => { calls.allowed++ }
  if (load) source.planLoad = () => load
  if (agentPrompt !== null) source.agentPrompt = agentPrompt ?? ((id) => `Prompt for run ${id}`)
  else delete source.agentPrompt
  const given: Starter | undefined = starter === null ? undefined : starter ?? {
    runsApp: () => false,
    preview: async (input) => (input.target ? PREVIEW() : FOUND),
    targets: async () => TARGETS,
    hosts: () => ['claude'],
    start: async (argv) => { calls.start.push(argv); return { run: '9-1', lines: [] } },
  }
  const tree = <NextApp source={source} repo="my-app · main" size={size} queue={memoryQueue()} pollMs={20} copy={(text) => { calls.copied.push(text); return { program: 'xclip' } }} {...(initial ? { initial } : {})} notify={(text) => { calls.notified.push(text) }} {...(release ? { release } : {})} {...(agents ? { agents: { hosts: () => agents.hosts as never, launch: (host: string, prompt: string, cwd: string) => { calls.launched.push({ host, prompt, cwd }); return undefined } } } : {})} {...(given ? { starter: given } : {})} />
  const app = render(tree)
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) { app.stdin.write(key); await settle() }
    return frame()
  }
  return { app, frame, press, source, calls, state }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

const BIG = { columns: 100, rows: 30 }

describe('typedTarget', () => {
  it('reads a PR number, a range and a commit, and nothing else', () => {
    expect(typedTarget('12')).toEqual({ kind: 'pr', pr: 12 })
    expect(typedTarget('#12')).toEqual({ kind: 'pr', pr: 12 })
    expect(typedTarget('origin/main..feature')).toEqual({ kind: 'range', range: 'origin/main..feature' })
    expect(typedTarget('0123abc')).toEqual({ kind: 'commit', rev: '0123abc' })
    expect(typedTarget('HEAD~2')).toEqual({ kind: 'commit', rev: 'HEAD~2' })
    expect(typedTarget('hello world')).toBeUndefined()
    expect(typedTarget('')).toBeUndefined()
    expect(typedTarget('--upload-pack=x')).toBeUndefined()
    expect(typedTarget('-x..HEAD')).toBeUndefined()
    // Seven digits are an abbreviated commit, not a PR.
    expect(typedTarget('1234567')).toEqual({ kind: 'commit', rev: '1234567' })
  })
})

describe('the new TUI: New review', () => {
  it('opens with n, lists the open PRs, and filters and types a target', async () => {
    const { app, frame, press } = open(BIG)
    await settle()
    const text = await press('n')
    expect(text).toContain('New review')
    expect(text).toContain('#21')
    expect(text).toContain('Add the export button')
    expect(text).toContain('ana')
    // The tabs, with what each holds; it opens on the PRs. What `run start` would pick is the first row of its own tab (here, Commits).
    expect(text).toContain('Stacks 0')
    expect(text).toContain('PRs 1')
    expect(text).toContain('Commits 1')
    expect(text).toContain('Uncommitted 0')
    expect(text).not.toContain('origin/main..HEAD (this branch)')
    expect(await press(KEY.tab)).toContain('origin/main..HEAD (this branch)')
    expect(frame()).not.toContain('Add the export button')
    await press(KEY.shiftTab)
    await press('4', '2')
    expect(frame()).toContain('PR #42')
    expect(frame()).toContain('what you typed')
    fits(frame(), BIG)
    // esc closes the popup, back to the inbox.
    await press(KEY.escape, KEY.escape)
    expect(frame()).not.toContain('New review ›')
    app.unmount()
  })

  it('keeps the lists on their own tabs: tab and shift-tab go round, typing filters the open one, a typed target shows on every tab', async () => {
    const lower = { ...PR_21, number: 20, title: 'Add the export model', additions: 10, deletions: 2 }
    const commit = { sha: 'abc1234', subject: 'Save the export', age: '2h', ahead: true }
    const targets: Targets = { ...TARGETS, prs: [PR_21, lower], stacks: [{ top: 21, prs: [lower, PR_21] }], commits: [commit, { ...commit, sha: 'def5678', subject: 'Older work', ahead: false }], uncommitted: 3, staged: 1 }
    const { app, frame, press } = open(BIG, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW() : FOUND), targets: async () => targets, hosts: () => ['claude'], start: async () => ({ run: '9-1', lines: [] }) } })
    await settle()
    await press('n')
    await settle()
    expect(frame()).toContain('Stacks 1   PRs 2   Commits 3   Uncommitted 2')
    // Round: PRs, Commits, Uncommitted, Stacks, and back to the PRs.
    expect(await press(KEY.tab)).toContain('abc1234  Save the export')
    expect(frame()).toContain('on this branch')
    expect(frame()).toContain('def5678  Older work')
    expect(frame()).toContain('origin/main..HEAD (this branch)')
    expect(await press(KEY.tab)).toContain('Uncommitted work')
    expect(frame()).toContain('Only what is staged')
    expect(await press(KEY.tab)).toContain('Stack  #20 → #21')
    expect(await press(KEY.tab)).toContain('Add the export model')
    // Typing filters the open tab only.
    await press(...'older'.split(''))
    expect(frame()).toContain('Nothing matches')
    await press(KEY.tab)
    expect(frame()).toContain('def5678  Older work')
    expect(frame()).not.toContain('abc1234')
    // A typed target is a row on whichever tab is open, and picking it goes on.
    await press('\u007F', '\u007F', '\u007F', '\u007F', '\u007F', '7')
    expect(frame()).toContain('PR #7')
    expect(frame()).toContain('what you typed')
    await press(KEY.tab)
    expect(frame()).toContain('what you typed')
    await press(KEY.enter)
    await settle()
    expect(frame()).toContain('Depth')
    app.unmount()
  })

  it('shows a typed target once, not again as the suggestion, and shrinks the tabs when the popup is narrow', async () => {
    const SMALL = { columns: 50, rows: 24 }
    const { app, frame, press } = open(SMALL, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW() : { ...FOUND, target: { kind: 'pr', pr: 21 }, label: 'PR #21' }), targets: async () => TARGETS, hosts: () => ['claude'], start: async () => ({ run: '9-1', lines: [] }) } })
    await settle()
    await press('n')
    await settle()
    expect(frame()).toContain('PR #21 (this branch)')
    await press('2', '1')
    expect(frame().match(/PR #21/g)).toHaveLength(1)
    expect(frame()).toContain('what you typed')
    fits(frame(), SMALL)
    // The open tab keeps its name; the others a letter and their count.
    expect(frame()).toContain(' PRs ')
    expect(frame()).toContain(' S0 ')
    app.unmount()
  })

  it('says what an empty tab is missing', async () => {
    const { app, frame, press } = open(BIG)
    await settle()
    await press('n')
    await settle()
    await press(KEY.shiftTab)
    expect(frame()).toContain('No stacks')
    await press(KEY.tab, KEY.tab, KEY.tab)
    expect(frame()).toContain('Nothing uncommitted.')
    app.unmount()
  })

  it('moves the cursor in what you type, and edits there', async () => {
    const { app, frame, press } = open(BIG)
    await settle()
    await press('n', '4', '2')
    // Left twice puts the cursor before the 4, so a 1 goes in front: 42 becomes 142, and the cursor stays after the 1.
    await press(KEY.left, KEY.left, '1')
    expect(frame()).toContain('PR #142')
    await press('9')
    expect(frame()).toContain('PR #1942')
    // Backspace takes what is before the cursor, not the last character.
    await press('\u007F')
    expect(frame()).toContain('PR #142')
    // Home and end.
    await press('\u001B[H', '7')
    expect(frame()).toContain('PR #7142')
    await press('\u001B[F', '0')
    expect(frame()).toContain('PR #71420')
    app.unmount()
  })

  it('chooses a PR, shows how it will run, goes back with esc, and starts it with enter', async () => {
    const { app, frame, press, calls } = open(BIG)
    await settle()
    await press('n', KEY.down)
    await press(KEY.enter)
    await settle()
    let text = frame()
    expect(text).toContain('Kind')
    expect(text).toContain('Depth')
    expect(text).toContain('Start →')
    expect(text).toContain('34 lines')
    // l changes the depth; esc goes back to the list.
    await press('l')
    expect(frame()).not.toContain('Automatic')
    await press(KEY.escape)
    expect(frame()).toContain('New review')
    expect(frame()).not.toContain('Kind')
    await press(KEY.enter)
    await settle()
    await press(KEY.enter)
    await settle()
    expect(calls.start).toHaveLength(1)
    expect(calls.start[0]).toContain('21')
    expect(calls.start[0]).toContain('--host')
    expect(calls.drive.map((d) => d.id)).toEqual(['9-1'])
    // The run's own screen opens.
    text = frame()
    expect(text).toContain('PR #9')
    expect(text).toContain('Plan')
    expect(text).toContain('Audit')
    app.unmount()
  })

  it('asks before a repository\'s PR code runs here for the first time: y allows and starts, another key does not', async () => {
    const { app, frame, press, calls } = open(BIG, { question: 'Run PR code from this repository here?' })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    expect(await press(KEY.enter)).toContain('Run PR code from this repository here?')
    expect(calls.start).toHaveLength(0)
    await press('z')
    expect(frame()).toContain('Not started.')
    expect(calls.start).toHaveLength(0)
    await press(KEY.enter)
    await press('y')
    await settle()
    expect(calls.allowed).toBe(1)
    expect(calls.start).toHaveLength(1)
    app.unmount()
  })

  it('asks again when the plan already runs its limit of reviews, and starts only after y', async () => {
    const { app, frame, press, calls } = open(BIG, { load: { limit: 1, running: [{ id: '3-1', where: 'other-repo' }] } })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press(KEY.enter)
    expect(frame()).toContain('your limit')
    expect(calls.start).toHaveLength(0)
    await press('y')
    await settle()
    expect(calls.start).toHaveLength(1)
    app.unmount()
  })

  it('says why it cannot start when no agent is installed, and where nothing can start a review', async () => {
    const none = open(BIG, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW() : FOUND), targets: async () => TARGETS, hosts: () => [], start: async () => ({ run: '9-1', lines: [] }) } })
    await settle()
    await none.press('n', KEY.down, KEY.enter)
    await settle()
    expect(none.frame()).toContain('neither Claude Code nor Codex is on PATH')
    expect(none.frame()).not.toContain('Start →')
    none.app.unmount()
    const without = open(BIG, { starter: null })
    await settle()
    expect(await without.press('n')).toContain('Nothing can start a review from here')
    without.app.unmount()
  })

  it('shows a refused start as a message and stays in the popup', async () => {
    const calls: string[][] = []
    const { app, frame, press } = open(BIG, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW() : FOUND), targets: async () => TARGETS, hosts: () => ['claude'], start: async (argv) => { calls.push(argv); throw new Error('PR #21 is closed') } } })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press(KEY.enter)
    await settle()
    expect(calls).toHaveLength(1)
    expect(frame()).toContain('run start refused: PR #21 is closed')
    expect(frame()).toContain('Start →')
    app.unmount()
  })

  it('lists a stack of PRs as one review, and starts it from its top PR', async () => {
    const calls: string[][] = []
    const lower = { ...PR_21, number: 20, title: 'Add the export model', additions: 10, deletions: 2 }
    const targets: Targets = { ...TARGETS, prs: [PR_21, lower], stacks: [{ top: 21, prs: [lower, PR_21] }] }
    const { app, frame, press } = open(BIG, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW('the stack ending at PR #21') : FOUND), targets: async () => targets, hosts: () => ['claude'], start: async (argv) => { calls.push(argv); return { run: 'stack-aaaaaaaaaaaa-bbbbbbbbbbbb-1', lines: [] } } } })
    await settle()
    await press('n')
    await settle()
    expect(frame()).toContain('Stacks 1')
    // The stacks are on their own tab, the one before the PRs.
    await press(KEY.shiftTab)
    expect(frame()).toContain('Stack  #20 → #21')
    expect(frame()).toContain('2 PRs as one review')
    expect(frame()).not.toContain('Add the export model')
    await press(KEY.enter)
    await settle()
    expect(frame()).toContain('the stack ending at PR #21')
    await press(KEY.enter)
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(expect.arrayContaining(['run', 'start', '--stack', '21']))
    app.unmount()
  })

  it('asks what uncommitted work is for, and starts with that intent', async () => {
    const calls: string[][] = []
    const targets: Targets = { ...TARGETS, uncommitted: 2 }
    const { app, frame, press } = open(BIG, { starter: { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW('uncommitted work') : FOUND), targets: async () => targets, hosts: () => ['claude'], start: async (argv) => { calls.push(argv); return { run: '9-1', lines: [] } } } })
    await settle()
    await press('n')
    await settle()
    await press(KEY.tab, KEY.tab)
    expect(await press(KEY.enter)).toContain('What it is for, one line')
    await press(...'fix the retry'.split(''))
    expect(frame()).toContain('fix the retry')
    await press(KEY.enter)
    await settle()
    expect(frame()).toContain('Depth')
    await press(KEY.enter)
    await settle()
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('--intent')
    expect(calls[0]).toContain('fix the retry')
    app.unmount()
  })

  it('goes back from the intent line with esc, and takes an empty one as no intent', async () => {
    const targets: Targets = { ...TARGETS, uncommitted: 2 }
    const starter: Starter = { runsApp: () => false, preview: async (input) => (input.target ? PREVIEW('uncommitted work') : FOUND), targets: async () => targets, hosts: () => ['claude'], start: async () => ({ run: '9-1', lines: [] }) }
    const { app, frame, press } = open(BIG, { starter })
    await settle()
    await press('n')
    await settle()
    await press(KEY.tab, KEY.tab)
    await press(KEY.enter)
    expect(frame()).toContain('What it is for')
    await press(KEY.escape)
    expect(frame()).toContain('Type a PR number')
    await press(KEY.enter)
    await press(KEY.enter)
    await settle()
    expect(frame()).toContain('Depth')
    expect(frame()).toContain('Why: uncommitted work without an intent')
    app.unmount()
  })

  it('switches between the agents on PATH with h and shows who pays', async () => {
    const asked: (string | undefined)[] = []
    const starter: Starter = {
      runsApp: () => false, preview: async (input) => (input.target ? PREVIEW() : FOUND), targets: async () => TARGETS, hosts: () => ['claude', 'codex'],
      bill: async (host) => { asked.push(host); return { host: host ?? 'claude', kind: 'subscription', text: `the ${host} plan` } as never },
      start: async () => ({ run: '9-1', lines: [] }),
    }
    const { app, frame, press } = open(BIG, { starter })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    expect(frame()).toContain('Claude Code')
    expect(frame()).toContain('the claude plan')
    await press('h')
    await settle()
    expect(frame()).toContain('Codex')
    expect(frame()).toContain('the codex plan')
    expect(asked).toEqual(['claude', 'codex'])
    app.unmount()
  })

  it('shows the whole PR-code question, wrapped, at 40×14 and starts only on y', async () => {
    const size = { columns: 40, rows: 14 }
    const long = 'Reviews in my-app will install the PR\'s dependencies, run its tests and, where the project says how, start its app on your machine, outside any sandbox. Allow for this repository?'
    const { app, frame, press, calls } = open(size, { question: long })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press(KEY.enter)
    const text = frame()
    expect(text.replace(/[│\s]+/g, ' ')).toContain('outside any sandbox. Allow for this repository?')
    expect(text).toContain('y allow and start')
    fits(text, size)
    expect(calls.start).toHaveLength(0)
    app.unmount()
  })

  it('starts one run, whatever is pressed twice in one tick', async () => {
    const { app, press, calls } = open(BIG)
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    app.stdin.write(KEY.enter)
    app.stdin.write(KEY.enter)
    await settle()
    await settle()
    expect(calls.start).toHaveLength(1)
    expect(calls.drive).toHaveLength(1)
    app.unmount()
  })

  it('does not throw when the settings can not be read: it says so and does not start', async () => {
    const { app, frame, press, calls } = open(BIG, { question: () => { throw new Error('settings.json is not valid JSON') } })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press(KEY.enter)
    expect(frame()).toContain('Not started: settings.json is not valid JSON')
    expect(calls.start).toHaveLength(0)
    app.unmount()
  })

  it('fits at 40×14 in both moves', async () => {
    const size = { columns: 40, rows: 14 }
    const { app, frame, press } = open(size)
    await settle()
    fits(await press('n'), size)
    await press(KEY.down, KEY.enter)
    await settle()
    expect(frame()).toContain('Start')
    fits(frame(), size)
    app.unmount()
  })
})

describe('the new TUI: the running screen', () => {
  it('opens from a running card, lists the stages with where the run is, and goes back with esc', async () => {
    const { app, frame, press } = open(BIG)
    await settle()
    const card = frame()
    expect(card).toContain('Watch →')
    const text = await press(KEY.enter)
    expect(text).toContain('PR #9')
    expect(text).toMatch(/Running audit/)
    expect(text).toContain('2/8 stages')
    expect(text).toMatch(/✓ Plan/)
    expect(text).toMatch(/▶ Audit/)
    expect(text).toContain('Tokens')
    expect(text).toContain('Revert')
    expect(text).toContain('x cancel')
    fits(text, BIG)
    await press(KEY.escape)
    expect(frame()).toContain('Watch →')
    app.unmount()
  })

  it('cancels only after y, and says what the CLI said', async () => {
    const { app, frame, press, calls } = open(BIG)
    await settle()
    await press(KEY.enter)
    expect(await press('x')).toContain('Cancel run 9-1?')
    await press('n')
    expect(calls.acted).toHaveLength(0)
    await press('x', 'y')
    await settle()
    expect(calls.acted).toEqual([{ id: '9-1', command: 'cancel' }])
    expect(frame()).toContain('run 9-1: cancelled')
    app.unmount()
  })

  it('runs a run nothing runs yet with r, after y, and says the confirmation first', async () => {
    const { app, frame, press, calls } = open(BIG, { drive: 'start', progressOver: { unclaimed: true, activity: 'ready' }, done: 0 })
    await settle()
    await press(KEY.enter)
    const text = frame()
    expect(text).toContain('nothing runs this review')
    expect(text).toContain('r runs it with your own')
    expect(text).not.toMatch(/\bR runs/)
    expect(await press('r')).toContain('Run 9-1 with your agent?')
    await press('y')
    await settle()
    expect(calls.drive).toEqual([{ id: '9-1', options: {} }])
    app.unmount()
  })

  it('asks the PR-code question before running it and records y', async () => {
    const { app, frame, press, calls } = open(BIG, { drive: 'start', question: 'Run PR code here?' })
    await settle()
    await press(KEY.enter, 'r', 'y')
    expect(frame()).toContain('allow')
    expect(frame()).toContain('run without')
    expect(calls.drive).toHaveLength(0)
    await press('y')
    await settle()
    expect(calls.allowed).toBe(1)
    expect(calls.drive).toHaveLength(1)
    app.unmount()
  })

  it('answers a budget checkpoint with the lowercase keys', async () => {
    const run = going({ drive: 'budget', budget: { tokens: 400_000, used: 420_000, left: ['nearby'] } as never })
    const { app, frame, press, calls } = open(BIG, { run, progressOver: { budget: { tokens: 400_000, used: 420_000, measured: false, recorded: 420_000, state: 'spent', decision: null, checkpoint: true, optionalPending: ['nearby'] } } })
    await settle()
    await press(KEY.enter)
    expect(frame()).toContain('Budget checkpoint')
    expect(frame()).toContain('r raises the budget')
    expect(await press('r')).toContain('Budget spent')
    await press('f')
    await settle()
    expect(calls.drive).toEqual([{ id: '9-1', options: { budget: 'finish' } }])
    app.unmount()
  })

  it('opens the review, rings the bell and notifies when the run you watch finishes', async () => {
    const runs: Parameters<typeof fixtureSource>[0] = [{ id: '9-1', review: codeReview(), state: 'active' }]
    const { app, frame, press, calls, state } = open(BIG, { runs })
    await settle()
    await press(KEY.enter)
    expect(frame()).toMatch(/Running audit/)
    expect(calls.notified).toEqual([])
    // The run finishes between two polls: its report can be read, and the progress says so.
    runs[0].state = 'finished'
    state.run = { ...state.run, state: 'finished', finishedAt: '2026-11-20T10:00:00.000Z' }
    state.progress = { ...progressOf(state.run, 8, { state: 'finished' }), stages: STAGES.map((stage) => ({ stage, state: 'done' as const, waitingOn: [], ready: false })) }
    for (let i = 0; i < 10 && !calls.notified.length; i++) await settle()
    await settle()
    expect(calls.notified).toEqual(['ReviewKit: review of PR #9 finished'])
    expect(frame()).toContain('● Understand')
    expect(frame()).toContain('PR #9 finished: here is its review.')
    app.unmount()
  })

  it('opening a run that was already finished does not ring the bell', async () => {
    const runs: Parameters<typeof fixtureSource>[0] = [{ id: '9-1', review: codeReview(), state: 'active' }]
    const { app, frame, press, calls, state } = open(BIG, { runs })
    await settle()
    // Finished before the screen's first read.
    runs[0].state = 'finished'
    state.run = { ...state.run, state: 'finished', finishedAt: '2026-11-20T10:00:00.000Z' }
    state.progress = { ...progressOf(state.run, 8, { state: 'finished' }), stages: STAGES.map((stage) => ({ stage, state: 'done' as const, waitingOn: [], ready: false })) }
    await press(KEY.enter)
    await settle()
    expect(calls.notified).toEqual([])
    expect(frame()).toContain('● Understand')
    app.unmount()
  })

  it('shows a run that stopped, with how, and stays on it until esc', async () => {
    const { app, frame, press, state } = open(BIG)
    await settle()
    await press(KEY.enter)
    state.run = { ...state.run, state: 'abandoned', disposition: 'cancelled' }
    state.progress = progressOf(state.run, 2, { state: 'abandoned', disposition: 'cancelled', activity: undefined })
    for (let i = 0; i < 5 && !/Stopped after/.test(frame()); i++) await settle()
    expect(frame()).toMatch(/Stopped after .*cancelled/)
    await press(KEY.escape)
    expect(frame()).not.toContain('Stopped after')
    app.unmount()
  })

  it('fits 40×14 and 60×20, with the confirmation question and the hand-off keys', async () => {
    for (const size of [{ columns: 40, rows: 14 }, { columns: 60, rows: 20 }]) {
      const { app, frame, press } = open(size)
      await settle()
      await press(KEY.enter)
      fits(frame(), size)
      await press('x')
      fits(frame(), size)
      app.unmount()
    }
  })

  it('keeps its rows apart at 40×14 with a budget checkpoint, and cuts the notes rather than the stages', async () => {
    const size = { columns: 40, rows: 14 }
    const run = going({ drive: 'budget', budget: { tokens: 400_000, used: 420_000, left: ['nearby', 'handoff'] } as never })
    const { app, frame, press } = open(size, { run, progressOver: { budget: { tokens: 400_000, used: 420_000, measured: false, recorded: 420_000, state: 'spent', decision: null, checkpoint: true, optionalPending: ['nearby', 'handoff'] } } })
    await settle()
    await press(KEY.enter)
    const text = frame()
    fits(text, size)
    expect(text).toContain('PR #9')
    expect((text.match(/^ *[✓▶·] [A-Z]/gm) ?? []).length).toBeGreaterThanOrEqual(3)
    app.unmount()
  })

  it('cards for a running or waiting run carry the run to watch', () => {
    const run = going()
    const card = cardOf({ pr: 9, target: 'pr-9', subject: 'PR #9', runs: [run], lastActive: run.createdAt }, undefined, run, progressOf(run, 2))
    expect(card.group).toBe('running')
    expect(card.run).toBe('9-1')
    const waiting = going({ waitingFor: 'confirmation', waitingReason: 'confirm the estimate' })
    const wcard = cardOf({ pr: 9, target: 'pr-9', subject: 'PR #9', runs: [waiting], lastActive: run.createdAt }, undefined, waiting)
    expect(wcard.group).toBe('needs')
    expect(wcard.run).toBe('9-1')
  })
})

describe('the new TUI: prepare to test (h on Test)', () => {
  it('asks first, prepares the app only after y, and shows its panel', async () => {
    const { app, frame, press, calls } = open(BIG, { runs: [{ id: '7-1', review: qaReview() }], initial: 7, noActive: true })
    await settle()
    for (let i = 0; i < 6 && !/● Test/.test(frame()); i++) await press(KEY.tab)
    expect(frame()).toMatch(/● Test/)
    expect(frame()).toContain('h prepare to test')
    expect(await press('h')).toContain('Prepare run 7-1 to test by hand?')
    await press('n')
    expect(calls.handoffs).toHaveLength(0)
    expect(frame()).toMatch(/● Test/)
    await press('h', 'y')
    await settle()
    expect(calls.handoffs.map((one) => one.id)).toEqual(['7-1'])
    // The hand-off panel has the screen, with its own keys; esc closes it.
    expect(frame()).not.toMatch(/Check \d of \d/)
    await press(KEY.escape)
    expect(frame()).toMatch(/Check \d of \d/)
    app.unmount()
  })

  it('leaves the review you moved on to alone when a hand-off finishes later', async () => {
    const { app, frame, press, source } = open(BIG, { runs: [{ id: '7-1', review: qaReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], initial: 7, noActive: true })
    let release: () => void = () => {}
    source.handoff = () => new Promise((resolve) => { release = () => resolve('running') })
    await settle()
    for (let i = 0; i < 6 && !/● Test/.test(frame()); i++) await press(KEY.tab)
    await press('h', 'y')
    await settle()
    // Out of the panel, out of the review, into the other one.
    await press(KEY.escape, KEY.escape)
    expect(frame()).not.toMatch(/● Test/)
    await press(KEY.enter)
    const other = frame()
    expect(other).toMatch(/PR #\d/)
    const crumb = other.split('\n')[0]
    release()
    await settle()
    await settle()
    expect(frame().split('\n')[0]).toBe(crumb)
    expect(frame()).toMatch(/[●○] Understand|● Test|● Findings/)
    app.unmount()
  })

  it('does not take h for "previous check" any more: the arrows still move', async () => {
    const { app, frame, press } = open(BIG, { runs: [{ id: '7-1', review: qaReview() }], initial: 7, noActive: true })
    await settle()
    for (let i = 0; i < 6 && !/● Test/.test(frame()); i++) await press(KEY.tab)
    await press(KEY.right)
    expect(frame()).toMatch(/Check 2 of/)
    await press(KEY.left)
    expect(frame()).toMatch(/Check 1 of/)
    app.unmount()
  })
})

describe('the new TUI: handing a review to your agent (a)', () => {
  it('copies the prompt for the run the review shows', async () => {
    const { app, frame, press, calls } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], initial: 7, noActive: true })
    await settle()
    await press('a')
    expect(calls.copied).toEqual(['Prompt for run 7-1'])
    expect(frame()).toContain('Copied. Paste it into Claude or Codex.')
    app.unmount()
  })

  it('copies it from the inbox card too, without opening the review', async () => {
    const { app, frame, press, calls } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], noActive: true })
    await settle()
    expect(frame()).toContain('a agent prompt')
    await press('a')
    expect(calls.copied).toEqual(['Prompt for run 7-1'])
    expect(frame()).toContain('Copied. Paste it into Claude or Codex.')
    expect(frame()).toContain('my-app · main')
    app.unmount()
  })

  it('says so when there is no finished run to hand over', async () => {
    const { app, frame, press, calls } = open(BIG, {})
    await settle()
    await press('a')
    expect(calls.copied).toEqual([])
    expect(frame()).toContain('No finished run to hand to your agent yet.')
    app.unmount()
  })

  it('says why when the prompt cannot be made', async () => {
    const { app, frame, press, calls } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], initial: 7, noActive: true, agentPrompt: () => { throw new Error('the run is gone') } })
    await settle()
    await press('a')
    expect(calls.copied).toEqual([])
    expect(frame()).toContain('refused: the run is gone')
    app.unmount()
  })

  it('says so when there is no installation to point an agent at', async () => {
    const { app, frame, press, calls } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], initial: 7, noActive: true, agentPrompt: null })
    await settle()
    await press('a')
    expect(calls.copied).toEqual([])
    expect(frame()).toContain('There is no installation to point an agent at.')
    app.unmount()
  })
})

describe('the new TUI: New review, copy the command (c)', () => {
  it('copies the run start command as a person would type it', async () => {
    const { app, frame, press, calls } = open(BIG)
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press('c')
    expect(calls.copied[0]).toMatch(/^reviewkit run start .*21/)
    expect(frame()).toMatch(/opied/)
    app.unmount()
  })
})

describe('the new TUI: New review, full scope (f)', () => {
  const again = (): Starter => ({
    runsApp: () => false,
    preview: async (input) => (input.target ? { ...PREVIEW(), ...(input.full ? {} : { incremental: { run: '21-1', since: 'abc1234' }, change: { files: 1, lines: 3, excluded: 0 } }) } : FOUND),
    targets: async () => TARGETS,
    hosts: () => ['claude'],
    start: async () => ({ run: '9-1', lines: [] }),
  })
  it('says a PR reviewed before gets only what is new, and f asks for all of it again with --full', async () => {
    const calls: string[][] = []
    const starter: Starter = { ...again(), start: async (argv) => { calls.push(argv); return { run: '9-1', lines: [] } } }
    const { app, frame, press } = open(BIG, { starter })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    expect(frame()).toContain('Since run 21-1')
    expect(frame()).toContain('f scope')
    await press('f')
    await settle()
    expect(frame()).toContain('All of it again (--full)')
    // f again goes back to what is new.
    await press('f')
    await settle()
    expect(frame()).toContain('Since run 21-1')
    await press('f')
    await settle()
    expect(frame()).toContain('34 lines')
    await press(KEY.enter)
    await settle()
    expect(calls[0]).toContain('--full')
    app.unmount()
  })

  it('does not carry --full over to the next target, and says when there is nothing to redo', async () => {
    const { app, frame, press } = open(BIG, { starter: again() })
    await settle()
    await press('n', KEY.down, KEY.enter)
    await settle()
    await press('f')
    await settle()
    expect(frame()).toContain('All of it again')
    await press(KEY.escape, KEY.enter)
    await settle()
    expect(frame()).not.toContain('All of it again')
    app.unmount()
    const plain = open(BIG)
    await settle()
    await plain.press('n', KEY.down, KEY.enter)
    await settle()
    await plain.press('f')
    expect(plain.frame()).toContain('no earlier review')
    plain.app.unmount()
  })

  it('refuses it for a range or a commit, which are always reviewed whole', async () => {
    const { app, frame, press } = open(BIG)
    await settle()
    await press('n', 'a', '.', '.', 'b', KEY.enter)
    await settle()
    expect(frame()).not.toContain('f scope')
    await press('f')
    expect(frame()).toContain('Full review: commits, ranges, stacks and uncommitted work are always reviewed whole.')
    app.unmount()
  })
})

describe('the new TUI: the running screen measures tokens and notices a stalled run', () => {
  it('shows what the host logs measure, and says when it was measured', async () => {
    const { app, frame } = open(BIG, { initial: 9, measure: async () => ({ used: 188_000, gaps: [] }) })
    await settle()
    await settle()
    await settle()
    expect(frame()).toContain('~188k')
    expect(frame()).toContain('measured')
    app.unmount()
  })

  it('says what the host logs lack when nothing was measured', async () => {
    const { app, frame } = open(BIG, { initial: 9, progressOver: { budget: { tokens: 400_000, used: null, measured: false, recorded: null, state: 'unmeasured', decision: null, checkpoint: false, optionalPending: [] } }, measure: async () => ({ used: null, gaps: ['No attributable host token records were found.'] }) })
    await settle()
    await settle()
    await settle()
    expect(frame()).toContain('No attributable host token records')
    app.unmount()
  })

  it('says a run with no stage running for hours may have been abandoned, and how to end it', async () => {
    const { app, frame } = open(BIG, { initial: 9, done: STAGES.length })
    await settle()
    expect(frame()).toContain('Nothing has happened for')
    expect(frame()).toContain('finishes it once its report is done')
    app.unmount()
  })
})

describe('the new TUI: A opens the agent', () => {
  const ONE = { runs: [{ id: '7-1', review: codeReview() }], initial: 7, noActive: true }
  it('opens the only installed agent with the prompt, from the review and from its card, and comes back', async () => {
    const { app, frame, press, calls } = open(BIG, { ...ONE, agents: { hosts: ['claude'] } })
    await settle()
    await press('A')
    await settle()
    expect(calls.launched).toEqual([{ host: 'claude', prompt: 'Prompt for run 7-1', cwd: '/nonexistent-checkout' }])
    expect(frame()).toContain('Back from Claude Code.')
    await press(KEY.escape)
    await press('A')
    await settle()
    expect(calls.launched).toHaveLength(2)
    app.unmount()
  })

  it('asks which when two are installed, and any other key cancels', async () => {
    const { app, frame, press, calls } = open(BIG, { ...ONE, agents: { hosts: ['claude', 'codex'] } })
    await settle()
    expect(await press('A')).toContain('c Claude Code · x Codex')
    await press('z')
    expect(calls.launched).toEqual([])
    expect(frame()).not.toContain('Open run')
    await press('A', 'x')
    await settle()
    expect(calls.launched.map((one) => one.host)).toEqual(['codex'])
    app.unmount()
  })

  it('does not let the choice keys reach the Send step behind it', async () => {
    const { app, press, calls } = open(BIG, { ...ONE, agents: { hosts: ['claude', 'codex'] } })
    await settle()
    await press('\r', 'w')
    await settle()
    await press('A', 'x')
    await settle()
    expect(calls.launched.map((one) => one.host)).toEqual(['codex'])
    expect(calls.acted).toEqual([])
    app.unmount()
  })

  it('says so when neither is on the PATH, or there is no finished run', async () => {
    const none = open(BIG, { ...ONE, agents: { hosts: [] } })
    await settle()
    expect(await none.press('A')).toContain('Neither claude nor codex is on PATH')
    none.app.unmount()
    const early = open(BIG, { agents: { hosts: ['claude'] } })
    await settle()
    expect(await early.press('A')).toContain('No finished run to hand to your agent yet.')
    expect(early.calls.launched).toEqual([])
    early.app.unmount()
  })
})

describe('the new TUI: reviewkit ui <pr> on a PR with a run going', () => {
  it('opens the running screen, as its inbox card does', async () => {
    const { app, frame } = open(BIG, { initial: 9 })
    await settle()
    expect(frame()).toContain('running')
    expect(frame()).toContain('x cancel')
    app.unmount()
  })
})

describe('the new TUI: the update notice', () => {
  it('shows a newer release under the inbox, once it is known', async () => {
    const { app, frame } = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], noActive: true, release: async () => 'ReviewKit 0.4.0 is out: run reviewkit update' })
    await settle()
    expect(frame()).toContain('ReviewKit 0.4.0 is out')
    app.unmount()
  })

  it('shows nothing when the check finds nothing or fails', async () => {
    const none = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], noActive: true, release: async () => undefined })
    await settle()
    expect(none.frame()).not.toContain('is out')
    none.app.unmount()
    const failed = open(BIG, { runs: [{ id: '7-1', review: codeReview() }], noActive: true, release: () => Promise.reject(new Error('offline')) })
    await settle()
    expect(failed.frame()).toContain('PR #7')
    failed.app.unmount()
  })
})

describe('the new TUI: a review\'s runs (o)', () => {
  const RUNS = [{ id: '7-1', review: codeReview() }, { id: '7-2', review: codeReview(), finishedAt: '2026-11-21T09:00:00.000Z' }]

  it('lists the runs newest first, opens a finished one\'s stages without leaving them, and esc goes back through the list to the step you were on', async () => {
    const { app, frame, press } = open(BIG, { runs: RUNS, initial: 7, noActive: true })
    await settle()
    expect(frame()).toContain('Runs 2')
    await press('\t')
    const list = await press('o')
    expect(list).toContain('2 runs')
    expect(list.indexOf('7-2')).toBeLessThan(list.indexOf('7-1'))
    expect(list).toContain('finished')
    await press('j', '\r')
    await settle()
    await settle()
    // The stages of the finished run, not its review.
    expect(frame()).toContain('x cancel')
    expect(frame()).not.toContain('Understand')
    await press(KEY.escape)
    await settle()
    // Back on the list with the second row still chosen.
    expect(frame()).toMatch(/›\s+\S*\s*7-1/)
    await press(KEY.escape)
    await settle()
    // The step it was left on, not Understand.
    expect(frame()).toContain('● Read')
    app.unmount()
  })

  it('moves the cursor in the run filter and edits there', async () => {
    const { app, frame, press } = open(BIG, { runs: RUNS, initial: 7, noActive: true })
    await settle()
    await press('o', '/', '7', '2')
    await press(KEY.left, '-')
    expect(frame()).toContain('filter: 7-2')
    await press(KEY.left, KEY.left, 'x')
    expect(frame()).toContain('filter: x7-2')
    app.unmount()
  })

  it('filters the list with / (a comma typed there is text), and says when nothing matches', async () => {
    const { app, frame, press } = open(BIG, { runs: RUNS, initial: 7, noActive: true })
    await settle()
    await press('o', '/', '7', '-', '2')
    expect(frame()).not.toContain('7-1')
    await press(',')
    expect(frame()).toContain('filter: 7-2,')
    expect(frame()).not.toContain('Settings')
    await press('\u007F', '\r')
    expect(frame()).toContain('1 run')
    expect(frame()).not.toContain('7-1')
    await press('/', 'z', 'z', '\r')
    expect(frame()).toContain('No run matches.')
    app.unmount()
  })
})
