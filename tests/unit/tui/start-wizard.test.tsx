// The start wizard rendered with ink-testing-library over seeded git repositories, at
// 100×30 and 60×20: each step as a snapshot, the prompts refusing hostile values, QA
// offered only when the project can run the app, and the whole way through to a run
// that run progress then follows. The preview and run start run as the TUI runs them,
// in child processes from dist/ (`pnpm build` first).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import { openSource } from '../../../scripts/tui/source'
import { openStarter, type Starter } from '../../../scripts/tui/start-preview'
import { edit, GIT_ENV, LIST, seedGit, TASK, useEnv, type Seeded } from './git-seed'
import { codeReview, INJECTED, PAYLOADS } from './fixtures'
import { seedRun } from './seed'

const SIZES: Size[] = [{ columns: 100, rows: 30 }, { columns: 60, rows: 20 }]
const KEY = { enter: '\r', down: '\u001B[B', up: '\u001B[A', escape: '\u001B', backspace: '\u007F' }
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

let dir: string
let repo: Seeded
let restore: () => void
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-wizard-'))
  repo = seedGit(join(dir, 'repo'))
  restore = useEnv({
    ...GIT_ENV, PATH: `${repo.tools}:${process.env.PATH}`, TMPDIR: dir,
    REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config'),
    CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex'),
  })
  delete process.env.REVIEWKIT_SESSION
})
afterEach(() => {
  restore()
  rmSync(dir, { recursive: true, force: true })
})

/** The branch `task`, two commits ahead of origin/main: what run start with no target reviews as a range. */
function branchWork() {
  repo.git('checkout', '-q', '-b', 'task')
  repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1, 2, 3]) })
  return repo.commit('List tasks', { 'src/list.ts': edit(LIST, [5]) })
}

function open(size: Size, { start = true, starter }: { start?: boolean; starter?: Starter } = {}) {
  const source = openSource(repo.root)
  const app = render(<App source={source} starter={starter ?? openStarter(repo.root)} start={start} size={size} pollMs={200} measureMs={60_000} />)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      app.stdin.write(key)
      await settle()
    }
    return frame()
  }
  const type = (text: string) => press(...text.split(''))
  /** Wait until the frame shows `text`: the preview and run start take a moment in their child processes. */
  const until = async (text: string | RegExp | ((frame: string) => boolean), ms = 20_000) => {
    const deadline = Date.now() + ms
    for (;;) {
      const now = frame()
      if (typeof text === 'string' ? now.includes(text) : text instanceof RegExp ? text.test(now) : text(now)) return now
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${String(text)} in:\n${now}`)
      await settle(50)
    }
  }
  return { app, frame, press, type, until, close: () => { app.unmount(); source.close() } }
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

/** The parts of a frame that change from run to run: none, once SHAs are fixed, but the temporary directory. */
const stable = (frame: string) => frame.split(dir).join('<dir>')

describe.each(SIZES)('the start wizard at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('walks target, purpose, level and confirm, then starts the run and follows it', async () => {
    branchWork()
    const view = open(size)
    const frames: Record<string, string> = {}
    frames.looking = view.frame()
    frames.target = await view.until('(found)')
    frames.purpose = await view.press(KEY.enter)
    frames.qaUnavailable = await view.press('j')
    expect(frames.qaUnavailable).toContain('Unavailable: --qa needs a "## Running the app" section')
    // QA can't be chosen: enter stays on the step.
    expect(await view.press(KEY.enter)).toContain('step 2/4')
    await view.press('k', KEY.enter)
    frames.level = await view.until('Automatic → Lite')
    frames.deep = await view.press('j', 'j', 'j')
    frames.confirm = await view.press(KEY.enter)
    expect(frames.confirm).toContain('$ reviewkit run start --range origin/main..HEAD --deep')
    frames.advanced = await view.press('j', KEY.enter)
    frames.excludePrompt = await view.press('j', KEY.enter)
    await view.type('src/list.ts')
    await view.press(KEY.enter)
    // A new exclude is a new preview: wait for it, so the frame doesn't depend on its timing.
    frames.excluded = await view.until((now) => !now.includes('Working out'))
    expect(frames.excluded).toContain('--exclude src/list.ts')
    frames.full = await view.press('j')
    expect(frames.full).toContain('Unavailable: commits, ranges')
    await view.press('k', 'x', 'k', 'k', KEY.enter)
    frames.done = stable(await view.until(/Started run|refused|made no run/))
    expect(frames.done).toMatch(/✓ Started run range-[0-9a-f]{12}-[0-9a-f]{12}-1/)
    expect(frames.done).toMatch(/Claude Code: \/reviewkit:review resume run[\s\S]*Codex: \$review resume run/)
    for (const frame of Object.values(frames)) fits(frame, size)
    for (const [step, frame] of Object.entries(frames)) expect(frame).toMatchSnapshot(`${name} ${step}`)
    // enter follows the run it started.
    const progress = await view.press(KEY.enter)
    expect(progress).toContain('ReviewKit · range-')
    expect(progress).toContain('Next: plan')
    view.close()
  }, 60_000)
})

describe('the start wizard', () => {
  const size = SIZES[0]

  it('asks for a PR, a commit or a range and refuses what can\'t go in the command', async () => {
    branchWork()
    const view = open(size)
    await view.until('(found)')
    await view.press('j', KEY.enter)
    await view.type('-1')
    expect(await view.press(KEY.enter)).toContain('a PR is a number, such as 42')
    await view.press(KEY.escape, 'j', KEY.enter)
    await view.type('--replace')
    expect(await view.press(KEY.enter)).toContain('a commit can\'t start with "-": it would be read as a flag')
    await view.press(KEY.escape, 'j', KEY.enter)
    // An escape sequence typed or pasted into a prompt is dropped before it is drawn or used.
    // Pasted: one write, as a terminal delivers a paste.
    const typed = await view.press(`HEAD~2..HEAD${PAYLOADS.red}`)
    expect(typed).not.toMatch(INJECTED)
    const purpose = await view.press(KEY.enter)
    expect(purpose).toContain('step 2/4')
    expect(purpose).toContain('$ reviewkit run start --range HEAD~2..HEADred')
    view.close()
  }, 60_000)

  it('offers QA when the project says how to run the app, and asks uncommitted work for its intent', async () => {
    repo.put('.reviewkit/project.md', '# Notes\n\n## Running the app\n\npnpm dev\n')
    repo.git('add', '-A')
    repo.git('commit', '-qm', 'Notes')
    repo.put('src/task.ts', edit(TASK, [4]))
    const view = open(size)
    const found = await view.until('(found)')
    expect(found).toMatch(/uncommitted changes \(snapshot [0-9a-f]{12}\) \(found\)/)
    const intent = await view.press(KEY.enter)
    expect(intent).toContain('What it is for, one line (enter alone: Lite only)')
    await view.type('Retry saves once')
    await view.press(KEY.enter)
    const qa = await view.press('j')
    expect(qa).not.toContain('Unavailable')
    await view.press(KEY.enter)
    const level = await view.until('Automatic → Standard')
    expect(level).toContain('QA runs at Standard unless you pick Deep')
    expect(await view.press('j')).toContain('Unavailable: QA runs at Standard, or Deep')
    await view.press('k', KEY.enter)
    expect(view.frame()).toContain(`$ reviewkit run start --uncommitted --intent 'Retry saves once' --qa`)
    view.close()
  }, 60_000)

  it('opens from the run picker with n, and esc goes back to it', async () => {
    seedRun(join(dir, 'state.db'), repo.root, codeReview())
    branchWork()
    const view = open(size, { start: false })
    expect(view.frame()).toContain('n new review')
    expect(await view.press('n')).toContain('ReviewKit · start a review')
    expect(await view.press(KEY.escape)).toContain('reviews in this repository')
    view.close()
  }, 60_000)

  it('draws no escape sequence from what git, gh or run start say', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const head = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1]) })
    repo.openPr(head, { headRefName: `task${PAYLOADS.clipboard}${PAYLOADS.link}` })
    const hostile: Starter = {
      ...openStarter(repo.root),
      start: async () => ({ code: 1, stdout: `PR #7 ${PAYLOADS.title}`, stderr: `reviewkit run refused: ${PAYLOADS.clear}${PAYLOADS.format}` }),
    }
    const view = open(size, { starter: hostile })
    const found = await view.until('(found)')
    expect(found).toContain('click here')
    expect(found).not.toMatch(INJECTED)
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    await view.press(KEY.enter, KEY.enter)
    await view.until('Automatic →')
    await view.press(KEY.enter)
    const refused = await view.press(KEY.enter)
    expect(refused).toContain('run start refused (exit 1)')
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    view.close()
  }, 60_000)
})
