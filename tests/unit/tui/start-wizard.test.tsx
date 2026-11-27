// The start wizard rendered with ink-testing-library over seeded git repositories, at
// 100×30 and 60×20: each step as a snapshot, the prompts refusing hostile values, QA
// offered only when the project can run the app, and the whole way through to a run
// that run progress then follows. The preview and run start run as the TUI runs them,
// in child processes from dist/ (`pnpm build` first).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import { openSource } from '../../../scripts/tui/source'
import { commandLine } from '../../../scripts/tui/start'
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

describe.each(SIZES)('the start wizard at $columns×$rows', (size) => {
  const name = `${size.columns}x${size.rows}`

  it('walks target, purpose, level and confirm, then starts the run and follows it', async () => {
    branchWork()
    const view = open(size)
    const frames: Record<string, string> = {}
    frames.looking = view.frame()
    frames.what = await view.until('(found)')
    // The cursor starts on the first option, as on Home; the kind run start found is only marked.
    await pick(view, 'Commits')
    frames.target = await view.press(KEY.enter)
    // Cut at 60 columns, so its details keep their column.
    expect(frames.target).toContain(size.columns >= 100 ? 'The whole branch: origin/main..HEAD (found)' : 'The whole branch: origin/main')
    frames.purpose = await view.press(KEY.enter)
    frames.qaUnavailable = await view.press('j')
    expect(paneText(frames.qaUnavailable)).toContain('Unavailable: --qa needs a "## Running the app" section')
    // QA can't be chosen: enter stays on the step.
    expect(await view.press(KEY.enter)).toContain(size.rows >= 18 ? 'step 3 of 5' : 'Code review, or QA?')
    await view.press('k', KEY.enter)
    frames.level = await view.until('Automatic → Lite')
    frames.deep = await view.press('j', 'j', 'j')
    frames.confirm = await view.press(KEY.enter)
    expect(paneLines(frames.confirm).join('')).toContain('$ reviewkit run start --range origin/main..HEAD --deep')
    frames.advanced = await view.press('j', KEY.enter)
    frames.excludePrompt = await view.press('j', KEY.enter)
    await view.type('src/list.ts')
    await view.press(KEY.enter)
    // A new exclude is a new preview: wait for it, so the frame doesn't depend on its timing.
    frames.excluded = await view.until((now) => !now.includes('Working out'))
    const rows = paneLines(frames.excluded)
    const at = rows.findIndex((line) => line.startsWith('$ '))
    expect(rows[at] + rows[at + 1]).toContain('--exclude src/list.ts')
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
    expect(progress).toMatch(/review  ›  [0-9a-f]{7}\.\.[0-9a-f]{7}/)
    expect(progress).toContain('Not started: no agent is running this review yet')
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
    expect(await view.press('v')).toContain("$ reviewkit run start --range 'HEAD~2..HEADred'")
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
    expect(view.frame()).toContain(`$ reviewkit run start --uncommitted --intent 'Retry saves once' --qa`)
    view.close()
  }, 60_000)

  it('replaces the review it was opened from with the run it starts, so esc and the sidebar\'s Review find the new one', async () => {
    seedRun(join(dir, 'state.db'), repo.root, codeReview())
    branchWork()
    // 60 columns: no sidebar, so esc goes back down the stack.
    const narrow = { columns: 60, rows: 20 }
    const source = openSource(repo.root)
    const app = render(<App source={source} starter={openStarter(repo.root)} initial={{ pr: 7 }} size={narrow} pollMs={200} measureMs={60_000} />)
    const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
    const view = { frame, press: async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() } }
    const until = async (text: string | RegExp) => {
      const deadline = Date.now() + 20_000
      while (!(typeof text === 'string' ? frame().includes(text) : text.test(frame()))) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${String(text)} in:\n${frame()}`)
        await settle(50)
      }
      return frame()
    }
    expect(frame()).toContain('PR #7')
    await view.press('\u000E')
    await until('(found)')
    await pick(view, 'Commits')
    await view.press(KEY.enter, KEY.enter, KEY.enter)
    await until('Automatic → Lite')
    await view.press(KEY.enter)
    await view.press(KEY.enter)
    await until(/Started run range-/)
    expect(await view.press(KEY.enter)).toMatch(/review  ›  [0-9a-f]{7}\.\.[0-9a-f]{7}/)
    // PR 7's review went from under it: esc goes to history, not back to PR 7.
    const under = await view.press(KEY.escape)
    expect(under).toContain('reviewkit  history')
    expect(under).not.toMatch(/review  ›  PR #7/)
    app.unmount()
    source.close()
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

  it('draws no escape sequence from what git, gh or run start say', async () => {
    repo.git('checkout', '-q', '-b', 'task')
    const head = repo.commit('Save tasks', { 'src/task.ts': edit(TASK, [1]) })
    repo.openPr(head, { headRefName: `task${PAYLOADS.clipboard}${PAYLOADS.link}` })
    const hostile: Starter = {
      ...openStarter(repo.root),
      start: async () => ({ code: 1, stdout: `PR #7 ${PAYLOADS.title}`, stderr: `reviewkit run refused: ${PAYLOADS.clear}${PAYLOADS.format}` }),
    }
    const view = open(size, { starter: hostile })
    await view.until('A pull request (found)')
    const found = await view.press(KEY.enter)
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    expect(found).toContain('(found)')
    await view.press(KEY.enter, KEY.enter)
    await view.until('Automatic →')
    await view.press(KEY.enter)
    const refused = await view.press(KEY.enter)
    expect(refused).toContain('run start refused (exit 1)')
    expect(view.app.lastFrame()).not.toMatch(INJECTED)
    view.close()
  }, 60_000)
})

describe('the command the wizard shows', () => {
  /** The real preview, and a run start that records the arguments it was given instead of running. */
  function recording() {
    const ran: string[][] = []
    const starter: Starter = { ...openStarter(repo.root), start: async (argv) => { ran.push(argv); return { code: 1, stdout: '', stderr: 'recorded' } } }
    return { starter, ran }
  }
  const intent = `Retry  the save  once; don't  lose $(it) ${'x'.repeat(120)}`

  async function toConfirm(view: ReturnType<typeof open>) {
    await view.until('Uncommitted work (found)')
    await pick(view, 'Uncommitted work')
    await view.press(KEY.enter, KEY.enter)
    await view.press(intent)
    await view.press(KEY.enter, KEY.enter)
    await view.until('Automatic → Lite')
    return view.press('j', 'j', KEY.enter)
  }

  it('is drawn whole and exact, and a shell reads what is drawn back to the arguments run start gets', async () => {
    repo.put('src/task.ts', edit(TASK, [4]))
    const size = { columns: 60, rows: 20 }
    const { starter, ran } = recording()
    const view = open(size, { starter })
    const confirm = await toConfirm(view)
    // Too long for the rows under the body: the start of it, and a marker.
    expect(confirm).toMatch(/… \d+ more rows?: v shows the whole command/)
    const whole = await view.press('v')
    fits(whole, size)
    const lines = paneLines(whole)
    const count = Number(/the whole command, above: (\d+) rows/.exec(whole)![1])
    // Every row but the last is the pane's full width, so a row ending in a space keeps it.
    const first = lines.findIndex((line) => line.startsWith('$ '))
    const drawn = lines.slice(first, first + count).map((line, i) => (i < count - 1 ? line : line.trimEnd())).join('')
    await view.press('v')
    await view.press(KEY.enter)
    expect(ran).toHaveLength(1)
    expect(drawn).toBe(`$ ${commandLine(ran[0])}`)
    expect(drawn).toContain(`'Retry  the save  once; don'\\''t  lose $(it) x`)
    const shell = spawnSync('sh', ['-c', `set -- ${drawn.replace(/^\$ reviewkit /, '')}; printf '%s\\0' "$@"`], { encoding: 'utf8' })
    expect(shell.stdout.split('\0').slice(0, -1)).toEqual(ran[0])
    expect(ran[0]).toContain(intent)
    view.close()
  }, 60_000)

  it('marks what it leaves out at 40×10, and the rest scrolls into view', async () => {
    repo.put('src/task.ts', edit(TASK, [4]))
    const size = { columns: 40, rows: 10 }
    const view = open(size, recording())
    const confirm = await toConfirm(view)
    fits(confirm, size)
    expect(confirm).toMatch(/… \d+ more rows?: v shows/)
    expect(paneLines(confirm).join('')).not.toContain('--standard')
    let seen = await view.press('v')
    for (let i = 0; i < 10 && !paneLines(seen).join('').includes('--standard'); i++) seen = await view.press('j')
    expect(paneLines(seen).join('')).toContain('--standard')
    view.close()
  }, 60_000)
})
