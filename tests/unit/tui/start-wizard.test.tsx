// The start wizard rendered with ink-testing-library over seeded git repositories, at
// 100×30 and 60×20: each step as a snapshot, the prompts refusing hostile values, QA
// refused with why, and the whole way through to Start (#161): `run start` sets the run up
// for real, `run drive` is stubbed (it would launch an agent), and the run's Stages follow.
// The preview runs as the TUI runs it, in a child process from dist/ (`pnpm build` first).
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { App, type Size } from '../../../scripts/tui/app'
import { openSource, type DriveOptions, type DriveStarted, type PlanLoad } from '../../../scripts/tui/source'
import { commandLine, QA_AT_DEEP } from '../../../scripts/tui/start'
import { openStarter, type Starter } from '../../../scripts/tui/start-preview'
import { edit, GIT_ENV, LIST, seedGit, TASK, useEnv, type Seeded } from './git-seed'
import { codeReview, flat, INJECTED, paneLines, paneText, PAYLOADS } from './fixtures'
import { openDb } from '../../../scripts/review/db'
import { prCodeAcknowledged } from '../../../scripts/review/pr-code-consent'
import { seedActive, seedRun } from './seed'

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

/** What the stubbed `run drive` was asked, and what it answers. */
interface Drives { calls: { id: string; options?: DriveOptions }[]; answer: () => Promise<DriveStarted> }

function open(size: Size, { start = true, starter, copied = [], drives = { calls: [], answer: async () => 'running' }, load, asks = false }: { start?: boolean; starter?: Starter; copied?: string[]; drives?: Drives; load?: PlanLoad; asks?: boolean } = {}) {
  const source = openSource(repo.root)
  // What runs on the host now: none unless a test says, whatever this machine's state database holds.
  source.planLoad = () => load ?? { limit: 3, running: [] }
  // Whether this repository allowed running PR code (#185): as if it had, unless a test asks about it.
  if (!asks) source.prCodeQuestion = () => undefined
  // run drive would launch the agent: here it records what it was asked.
  source.drive = (id, options) => { drives.calls.push({ id, options }); return drives.answer() }
  // No bill unless a test gives one: what `claude auth status` says on this machine is not the wizard's to pin.
  // Nor which agents are installed: Claude Code, as if on PATH.
  const app = render(<App source={source} starter={starter ?? { ...openStarter(repo.root), bill: undefined, hosts: () => ['claude'] }} start={start} size={size} pollMs={200} measureMs={60_000} copy={(text) => { copied.push(text); return { program: 'xclip' } }} />)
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

  it('walks target, purpose, level and confirm, then copies the run start command', async () => {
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
    expect(paneLines(frames.confirm).join('')).toContain('$ reviewkit run start 7 --deep --host claude')
    expect(paneText(frames.confirm)).toContain('Start the review')
    frames.advanced = await view.press('j', KEY.enter)
    frames.full = await view.press('j', KEY.enter)
    // A full review is a new preview: wait for it, so the frame doesn't depend on its timing.
    frames.full = await view.until((now) => now.includes('--full') && !now.includes('Working out'))
    expect(paneLines(frames.full).join('')).toContain('$ reviewkit run start 7 --deep --full --host claude')
    frames.copied = await view.press('c')
    expect(copied).toEqual(['reviewkit run start 7 --deep --full --host claude\n'])
    expect(frames.copied).toContain('copied the run start command')
    for (const frame of Object.values(frames)) fits(frame, size)
    for (const [step, frame] of Object.entries(frames)) expect(stable(frame)).toMatchSnapshot(`${name} ${step}`)
    // Nothing started: c only copies.
    const after = openSource(repo.root)
    expect([...after.recent(), ...after.active()]).toEqual([])
    after.close()
    view.close()
  }, 60_000)

  it('starts a review of commits: run start sets it up, run drive runs it, and its Stages follow (#161)', async () => {
    branchWork()
    const drives: Drives = { calls: [], answer: async () => 'running' }
    const view = open(size, { drives })
    await view.until('(found)')
    await pick(view, 'Commits')
    await view.press(KEY.enter, KEY.enter, KEY.enter)
    await view.until('Automatic → Lite')
    const confirm = await view.press(KEY.enter)
    expect(paneLines(confirm).join('')).toContain('$ reviewkit run start --range')
    await view.press(KEY.enter)
    // The note, cut to the footer's width at 60 columns: the run is checked below.
    const stages = await view.until(/Run range-\S+ is running/)
    fits(stages, size)
    const runs = openSource(repo.root)
    const [run] = runs.active()
    runs.close()
    expect(run).toMatchObject({ state: 'active', drive: 'start' })
    expect(run.target).toMatch(/^range-/)
    expect(drives.calls).toEqual([{ id: run.id, options: { host: 'claude' } }])
    // Its Stages, with what it does next.
    expect(paneText(stages)).toMatch(/Nothing runs this review yet|R runs it/)
    // The stub ran nothing, so the run is still unclaimed: R asks, and y runs it again, on the host its run start pinned.
    // The note is on the Stages' first frame: give its keys a moment to attach.
    await settle(300)
    const asked = await view.press('R')
    expect(asked, asked).toContain('CONFIRM')
    if (size.columns >= 100) expect(asked).toContain(`Run ${run.id} with your agent? It goes on if you quit.`)
    await view.press('y')
    await view.until(() => drives.calls.length === 2)
    expect(drives.calls).toEqual([{ id: run.id, options: { host: 'claude' } }, { id: run.id, options: {} }])
    view.close()
  }, 60_000)
})

describe('the start wizard', () => {
  const size = SIZES[0]

  it('asks before starting a review past the limit on a plan, lists what runs, and starts it only on y (#161)', async () => {
    prWork()
    const load: PlanLoad = { limit: 3, running: [{ id: '4-1', where: 'api' }, { id: '5-2', where: 'web' }, { id: '6-1', where: 'api' }] }
    const reach = async (view: ReturnType<typeof open>) => {
      await view.until('A pull request (found)')
      await view.press(KEY.enter)
      await view.until('Which pull request?')
      await view.press(KEY.enter)
      await view.until('Code review, or QA?')
      await view.press(KEY.enter)
      await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
      await view.press(KEY.enter)
      return view.until('Bill')
    }
    for (const kind of ['plan', 'api-key'] as const) {
      const started: string[][] = []
      const bill = { host: 'claude' as const, kind, text: kind === 'plan' ? 'your Claude plan (signed in, pro)' : 'API key (ANTHROPIC_API_KEY is set): billed per token' }
      const starter: Starter = {
        ...openStarter(repo.root), bill: async () => bill, hosts: () => ['claude'],
        // run start, stubbed: the question comes before anything is set up.
        start: async (argv) => { started.push(argv); throw new Error('stubbed') },
      }
      const view = open(size, { starter, load })
      await reach(view)
      const asked = await view.press(KEY.enter)
      if (kind === 'api-key') {
        // An API key has no limit: Start goes straight to run start.
        await view.until(() => started.length === 1)
        view.close()
        continue
      }
      expect(paneText(asked)).toContain('Start another? y yes · any other key no')
      expect(flat(paneText(asked))).toContain('3 reviews already run on Claude Code (4-1 in api, 5-2 in web, 6-1 in api), and your limit on your plan is 3 (planReviews)')
      expect(started).toEqual([])
      const left = await view.press('n')
      expect(left).toContain('Not started: nothing was set up.')
      expect(paneText(left)).toContain('Start the review')
      expect(started).toEqual([])
      await view.press(KEY.enter)
      await view.press('y')
      await view.until(() => started.length === 1)
      view.close()
    }
  }, 60_000)

  it('runs a run that does not wait even when run start printed "Confirmation required", and leaves one that waits for R (#161)', async () => {
    prWork()
    const dbFile = join(dir, 'state.db')
    // run start, stubbed: it sets the run up as `run start` records it, and prints the line a large estimate prints at any level.
    const starting = (waits: boolean) => async () => {
      const run = seedActive(dbFile, repo.root, { head: waits ? 'h-waits' : 'h-runs' })
      if (waits) {
        const db = openDb(dbFile)
        try { db.prepare("UPDATE runs SET waiting_for = 'confirmation', waiting_reason = 'Ultra: confirm the estimate' WHERE key = ?").run(run.key) } finally { db.close() }
      }
      return { run: run.id, lines: [`→ run ${run.id}, workspace somewhere`, 'Confirmation required: the estimate is large.'] }
    }
    for (const waits of [false, true]) {
      const drives: Drives = { calls: [], answer: async () => 'running' }
      const view = open(size, { drives, starter: { ...openStarter(repo.root), bill: undefined, hosts: () => ['claude'], start: starting(waits) } })
      await view.until('A pull request (found)')
      await view.press(KEY.enter)
      await view.until('Which pull request?')
      await view.press(KEY.enter)
      await view.until('Code review, or QA?')
      await view.press(KEY.enter)
      await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
      await view.press(KEY.enter)
      await view.until('Start the review')
      await view.press(KEY.enter)
      if (waits) {
        await view.until(/waits for you/)
        expect(drives.calls).toEqual([])
      } else {
        await view.until(/is running/)
        expect(drives.calls).toHaveLength(1)
      }
      view.close()
    }
  }, 60_000)

  it('asks once per repository before a review runs the PR\'s code: n starts it without recording, y records it, then it asks no more (#185)', async () => {
    prWork()
    const started: string[][] = []
    const starter: Starter = { ...openStarter(repo.root), bill: undefined, hosts: () => ['claude'], start: async (argv) => { started.push(argv); throw new Error('stubbed') } }
    const view = open(size, { starter, asks: true })
    const reach = async () => {
      await view.until('A pull request (found)')
      await view.press(KEY.enter)
      await view.until('Which pull request?')
      await view.press(KEY.enter)
      await view.until('Code review, or QA?')
      await view.press(KEY.enter)
      await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
      // Deep, so the route can't make it Lite, which runs no PR code.
      await view.press('j', 'j', 'j', KEY.enter)
      await view.until('Start the review')
    }
    await reach()
    const asked = await view.press(KEY.enter)
    expect(paneText(asked)).toContain('Allow? y yes · n no · any other key leaves it')
    expect(flat(paneText(asked))).toContain("Reviews in repo will install the PR's dependencies, run its tests and, where the project says how, start its app on your machine, outside any sandbox. Allow for this repository?")
    expect(started).toEqual([])
    // Any other key leaves it unstarted.
    expect(await view.press('x')).toContain('Not started: nothing was set up.')
    expect(started).toEqual([])
    const acknowledged = () => prCodeAcknowledged(repo.root)
    // n starts it without recording an answer.
    await view.press(KEY.enter)
    await view.press('n')
    await view.until(() => started.length === 1)
    expect(acknowledged()).toBe(false)
    // Asked again: y records it and starts.
    await view.until('Start the review')
    await view.press(KEY.enter)
    await view.until('Allow? y yes')
    await view.press('y')
    await view.until(() => started.length === 2)
    expect(acknowledged()).toBe(true)
    // Then Start asks no more.
    await view.until('Start the review')
    await view.press(KEY.enter)
    await view.until(() => started.length === 3)
    view.close()
  }, 60_000)

  it('never asks for a review that runs no PR code: at Lite, or with the revert check and execute off in the settings (#185)', async () => {
    prWork()
    const started: string[][] = []
    const starter: Starter = { ...openStarter(repo.root), bill: undefined, hosts: () => ['claude'], start: async (argv) => { started.push(argv); throw new Error('stubbed') } }
    const startAt = async (view: ReturnType<typeof open>, downs: string[]) => {
      await view.until('A pull request (found)')
      await view.press(KEY.enter)
      await view.until('Which pull request?')
      await view.press(KEY.enter)
      await view.until('Code review, or QA?')
      await view.press(KEY.enter)
      await view.until((now) => now.includes('Automatic →') && !now.includes('Working out'))
      await view.press(...downs, KEY.enter)
      await view.until('Start the review')
      await view.press(KEY.enter)
    }
    // Lite, the row after Automatic.
    const lite = open(size, { starter, asks: true })
    await startAt(lite, ['j'])
    await lite.until(() => started.length === 1)
    expect(lite.frame()).not.toContain('Allow? y yes')
    lite.close()
    // Deep, with the revert check and execute turned off.
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'config', 'settings.json'), JSON.stringify({ stages: { revertCheck: false, execute: false } }))
    const off = open(size, { starter, asks: true })
    await startAt(off, ['j', 'j', 'j'])
    await off.until(() => started.length === 2)
    expect(off.frame()).not.toContain('Allow? y yes')
    expect(started[0]).toContain('--lite')
    expect(prCodeAcknowledged(repo.root)).toBe(false)
    off.close()
  }, 60_000)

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

  it('asks uncommitted work for its intent, and offers QA when the project can run the app', async () => {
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
    // The project can run the app, and a run ReviewKit drives runs execute at Standard (#185): QA can be picked.
    const qa = await view.press('j')
    expect(paneText(qa)).not.toContain('Unavailable')
    expect(await view.press(KEY.enter)).not.toContain('Code review, or QA?')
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
    expect(paneLines(confirm).join('')).toContain('reviewkit run start 7')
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
    const argv = ['run', 'start', '7', '--standard', '--full', '--host', 'claude']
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

  it('names why QA can\'t start at Deep', () => {
    expect(QA_AT_DEEP).toContain('Standard in v1')
  })
})
