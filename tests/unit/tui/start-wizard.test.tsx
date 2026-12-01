// The start wizard rendered with ink-testing-library over seeded git repositories, at
// 100×30 and 60×20: each step as a snapshot, the prompts refusing hostile values, QA
// offered only when the project can run the app, and the whole way through to the
// headless review command it copies, the only review ReviewKit runs itself until #161.
// The preview runs as the TUI runs it, in a child process from dist/ (`pnpm build` first).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import { openSource } from '../../../scripts/tui/source'
import { commandLine, NOT_YET } from '../../../scripts/tui/start'
import { openStarter, type Starter } from '../../../scripts/tui/start-preview'
import { edit, GIT_ENV, LIST, seedGit, TASK, useEnv, type Seeded } from './git-seed'
import { codeReview, INJECTED, paneLines, paneText, PAYLOADS } from './fixtures'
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

/** The branch's work as PR 7: what the wizard runs a review of. */
function prWork() {
  const head = branchWork()
  repo.openPr(head)
  return head
}

function open(size: Size, { start = true, starter, copied = [] }: { start?: boolean; starter?: Starter; copied?: string[] } = {}) {
  const source = openSource(repo.root)
  // No bill unless a test gives one: what `claude auth status` says on this machine is not the wizard's to pin.
  const app = render(<App source={source} starter={starter ?? { ...openStarter(repo.root), bill: undefined }} start={start} size={size} pollMs={200} measureMs={60_000} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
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

/** Move down to the row whose label starts with `label`. */
async function pick(view: { frame: () => string; press: (...keys: string[]) => Promise<string> }, label: string) {
  for (let i = 0; i < 40 && !view.frame().split('\n').some((line) => line.includes(`› ${label}`)); i++) await view.press('j')
  expect(view.frame()).toContain(`› ${label}`)
}

function fits(frame: string, { columns, rows }: Size) {
  const lines = frame.split('\n')
  expect(lines.length).toBeLessThanOrEqual(rows)
  for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(columns)
}

/** The parts of a frame that change from run to run: none, once SHAs are fixed, but the temporary directory. */
const stable = (frame: string) => frame.split(dir).join('<dir>')

it('says on the last step which bill the review would use, before anything starts (#161)', async () => {
  prWork()
  const bill = { host: 'claude' as const, kind: 'plan' as const, text: 'your Claude plan (signed in, pro)' }
  const view = open({ columns: 100, rows: 30 }, { starter: { ...openStarter(repo.root), bill: async () => bill } })
  await view.until('A pull request (found)')
  await view.press(KEY.enter)
  await view.until('Which pull request?')
  await view.press(KEY.enter)
  await view.until('Code review, or QA?')
  await view.press(KEY.enter)
  await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
  const confirm = await view.press(KEY.enter)
  expect(paneText(confirm)).toMatch(/Bill\s+Claude Code · your Claude plan \(signed in, pro\)/)
  view.close()
})

describe.each(SIZES)('the start wizard at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('walks target, purpose, level and confirm, then copies the headless review that runs it', async () => {
    prWork()
    const copied: string[] = []
    const view = open(size, { copied })
    const frames: Record<string, string> = {}
    frames.looking = view.frame()
    frames.what = await view.until('A pull request (found)')
    frames.target = await view.press(KEY.enter)
    frames.purpose = await view.press(KEY.enter)
    frames.qaUnavailable = await view.press('j')
    expect(paneText(frames.qaUnavailable)).toContain('Unavailable: --qa needs a "## Running the app" section')
    // QA can't be chosen: enter stays on the step.
    expect(await view.press(KEY.enter)).toContain(size.rows >= 18 ? 'step 3 of 5' : 'Code review, or QA?')
    await view.press('k', KEY.enter)
    frames.level = await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
    frames.deep = await view.press('j', 'j', 'j')
    frames.confirm = await view.press(KEY.enter)
    expect(paneLines(frames.confirm).join('')).toContain('$ reviewkit review 7 --headless --deep')
    frames.advanced = await view.press('j', KEY.enter)
    frames.full = await view.press('j', KEY.enter)
    // A full review is a new preview: wait for it, so the frame doesn't depend on its timing.
    frames.full = await view.until((now) => now.includes('--full') && !now.includes('Working out'))
    expect(paneLines(frames.full).join('')).toContain('$ reviewkit review 7 --headless --deep --full')
    frames.copied = await view.press('k', 'k', KEY.enter)
    expect(copied).toEqual(['reviewkit review 7 --headless --deep --full\n'])
    expect(frames.copied).toContain('copied the review command')
    for (const frame of Object.values(frames)) fits(frame, size)
    for (const [step, frame] of Object.entries(frames)) expect(stable(frame)).toMatchSnapshot(`${name} ${step}`)
    // Nothing started: the wizard runs no command.
    const after = openSource(repo.root)
    expect([...after.recent(), ...after.active()]).toEqual([])
    after.close()
    view.close()
  }, 60_000)

  it('says ReviewKit can\'t run a review of commits yet (#161), and copies nothing', async () => {
    branchWork()
    const copied: string[] = []
    const view = open(size, { copied })
    await view.until('(found)')
    await pick(view, 'Commits')
    await view.press(KEY.enter, KEY.enter, KEY.enter)
    await view.until('Automatic → Lite')
    const confirm = await view.press(KEY.enter)
    expect(paneText(confirm)).toContain("can't run yet")
    expect(paneLines(confirm).join('')).not.toContain('$ reviewkit')
    await view.press(KEY.enter, 'c')
    expect(copied).toEqual([])
    view.close()
  }, 60_000)
})

describe('the start wizard', () => {
  const size = SIZES[0]

  it('asks for a PR, a commit or a range and refuses what can\'t go in the command', async () => {
    branchWork()
    const view = open(size)
    await view.until('(found)')
    // A PR, then the last row: one by number.
    await view.press('k', 'k', KEY.enter)
    await view.until((now) => !now.includes('Listing the open PRs'))
    await pick(view, 'Another PR, by number')
    await view.press(KEY.enter)
    await view.type('-1')
    expect(await view.press(KEY.enter)).toContain('a PR is a number, such as 42')
    await view.press(KEY.escape, KEY.escape, 'j', KEY.enter)
    await pick(view, 'A commit, by name')
    await view.press(KEY.enter)
    await view.type('--replace')
    expect(await view.press(KEY.enter)).toContain('a commit can\'t start with "-": it would be read as a flag')
    await view.press(KEY.escape, 'j', KEY.enter)
    // An escape sequence typed or pasted into a prompt is dropped before it is drawn or used.
    // Pasted: one write, as a terminal delivers a paste.
    const typed = await view.press(`HEAD~2..HEAD${PAYLOADS.red}`)
    expect(typed).not.toMatch(INJECTED)
    const purpose = await view.press(KEY.enter)
    expect(purpose).toContain('step 3 of 5')
    expect(purpose).toContain('range HEAD~2..HEADred')
    view.close()
  }, 60_000)

  it('offers QA when the project says how to run the app, and asks uncommitted work for its intent', async () => {
    repo.put('.reviewkit/project.md', '# Notes\n\n## Running the app\n\npnpm dev\n')
    repo.git('add', '-A')
    repo.git('commit', '-qm', 'Notes')
    repo.put('src/task.ts', edit(TASK, [4]))
    const view = open(size)
    await view.until('Uncommitted work (found)')
    await pick(view, 'Uncommitted work')
    expect(await view.press(KEY.enter)).toContain('All uncommitted work (found)')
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
    expect(paneText(view.frame())).toContain("can't run yet")
    view.close()
  }, 60_000)

  it('opens from the run picker with n, and esc goes back to it', async () => {
    seedRun(join(dir, 'state.db'), repo.root, codeReview())
    branchWork()
    const view = open(size, { start: false })
    expect(view.frame()).toContain('n new review')
    expect(await view.press('n')).toContain('What do you want to review?')
    expect(await view.press(KEY.escape)).toContain('reviewkit  history')
    view.close()
  }, 60_000)

  it('draws no escape sequence from what git or gh say', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const head = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1]) })
    repo.openPr(head, { headRefName: `task${PAYLOADS.clipboard}${PAYLOADS.link}`, title: `Save ${PAYLOADS.title}${PAYLOADS.clear}${PAYLOADS.format}` })
    const view = open(size)
    await view.until('A pull request (found)')
    const found = await view.press(KEY.enter)
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    expect(found).toContain('(found)')
    await view.press(KEY.enter, KEY.enter)
    await view.until('Automatic →')
    const confirm = await view.press(KEY.enter)
    expect(confirm).toContain('reviewkit review 7 --headless')
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    view.close()
  }, 60_000)
})

describe('the command the wizard shows', () => {
  async function toConfirm(view: ReturnType<typeof open>) {
    await view.until('would pick PR #7')
    await view.press(KEY.enter, KEY.enter, KEY.enter)
    await view.until('Automatic →')
    // Standard, then the full review: the longest command the wizard shows.
    await view.press('j', 'j', KEY.enter, 'j', KEY.enter, 'j', KEY.enter)
    return view.until('--full')
  }

  it('is drawn whole and exact, and a shell reads what is drawn back to the arguments the copied command has', async () => {
    prWork()
    const size = { columns: 60, rows: 20 }
    const copied: string[] = []
    const view = open(size, { copied })
    await toConfirm(view)
    const whole = await view.press('v')
    fits(whole, size)
    const lines = paneLines(whole)
    const count = Number(/the whole command, above: (\d+) rows?/.exec(whole)![1])
    // Every row but the last is the pane's full width, so a row ending in a space keeps it.
    const first = lines.findIndex((line) => line.startsWith('$ '))
    const drawn = lines.slice(first, first + count).map((line, i) => (i < count - 1 ? line : line.trimEnd())).join('')
    await view.press('v', 'c')
    expect(copied).toHaveLength(1)
    expect(drawn).toBe(`$ ${copied[0].trimEnd()}`)
    const argv = ['review', '7', '--headless', '--standard', '--full']
    expect(drawn).toBe(`$ ${commandLine(argv)}`)
    const shell = spawnSync('sh', ['-c', `set -- ${drawn.replace(/^\$ reviewkit /, '')}; printf '%s\\0' "$@"`], { encoding: 'utf8' })
    expect(shell.stdout.split('\0').slice(0, -1)).toEqual(argv)
    view.close()
  }, 60_000)

  it('fits 40×10, and v shows the whole command', async () => {
    prWork()
    const size = { columns: 40, rows: 10 }
    const view = open(size)
    fits(await toConfirm(view), size)
    const whole = await view.press('v')
    fits(whole, size)
    expect(paneLines(whole).join('')).toContain('--standard')
    view.close()
  }, 60_000)

  it('names why it has no command for what ReviewKit can\'t run yet', () => {
    expect(NOT_YET).toContain('#161')
  })
})
