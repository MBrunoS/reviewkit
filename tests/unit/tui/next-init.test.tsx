// Setting the repository up from the walkthrough: the offer block on the inbox (while .reviewkit/ is missing), the
// set-up screen (`i`), the agent it starts, "don't ask again" remembered per repository, and the ⚙ menu's entry.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { render } from 'ink-testing-library'
import { initPrompt } from '../../../scripts/review/init'
import { NextApp, type Size } from '../../../scripts/tui/next/app'
import { openInit, initOfferPath, type InitSource, type InitState } from '../../../scripts/tui/next/init-source'
import { memoryQueue } from '../../../scripts/tui/next/queue'
import { LOGO_LINES } from '../../../scripts/tui/next/logo'
import { codeReview, fixtureSource, qaReview } from './fixtures'
import { seedGit, useEnv } from './git-seed'

const KEY = { enter: '\r', escape: '\u001B', down: '\u001B[B' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const BIG: Size = { columns: 100, rows: 30 }

/** An init source that remembers what it was asked; `state` and `files` are what the repository looks like now. */
function fakeInit(first: InitState = 'offer') {
  const calls = { hidden: 0, prepared: 0, prompts: [] as boolean[] }
  const now = { state: first, files: [] as string[], keep: true }
  const source: InitSource = {
    state: () => now.state,
    files: () => now.files,
    hide() { calls.hidden++; now.state = 'hidden'; return now.keep },
    prompt(update) { calls.prompts.push(update); return `PROMPT(update=${update})` },
    prepare() { calls.prepared++ },
  }
  return { source, calls, now }
}

function open(size: Size, { init, hosts = ['claude', 'codex'], runs = [{ id: '7-1', review: codeReview() }, { id: '8-1', review: qaReview(), finishedAt: '2026-11-21T09:00:00.000Z' }], onLaunch }: {
  init?: InitSource
  hosts?: string[]
  runs?: Parameters<typeof fixtureSource>[0]
  /** What an agent does while it has the terminal: here, what it leaves behind. */
  onLaunch?: () => string | undefined
} = {}) {
  const fixture = fixtureSource(runs)
  const launched: { host: string; prompt: string; cwd: string }[] = []
  const copied: string[] = []
  const tree = <NextApp source={fixture.source} repo="my-app · main" size={size} queue={memoryQueue()} {...(init ? { init } : {})} copy={(text) => { copied.push(text); return { program: 'xclip' } }} agents={{ hosts: () => hosts as never, launch: (host, prompt, cwd) => { launched.push({ host, prompt, cwd }); return onLaunch?.() } }} />
  const app = render(tree)
  Object.defineProperty(Object.getPrototypeOf(app.stdout), 'columns', { get: () => size.columns, configurable: true })
  app.rerender(tree)
  const frame = () => stripVTControlCharacters(app.lastFrame() ?? '')
  const press = async (...keys: string[]) => { for (const key of keys) { app.stdin.write(key); await settle() } return frame() }
  return { app, frame, press, launched, copied, root: fixture.source.root }
}

describe('the set-up offer on the inbox', () => {
  it('shows a block above the reviews while the repository is not set up, and the hint for i', async () => {
    const { source } = fakeInit('offer')
    const { app, frame } = open(BIG, { init: source })
    await settle()
    const text = frame()
    expect(text).toContain("This repository isn't set up yet")
    expect(text).toContain('x Don\'t ask again')
    expect(text).toContain('i Set up →')
    expect(text).toContain('i set up')
    // It comes before the reviews.
    expect(text.indexOf("isn't set up yet")).toBeLessThan(text.indexOf('2 reviews need you'))
    app.unmount()
  })

  it('shows nothing when it is set up, when you said not to ask, or when nothing can set it up here', async () => {
    for (const init of [fakeInit('ready').source, fakeInit('hidden').source, undefined]) {
      const { app, frame } = open(BIG, init ? { init } : {})
      await settle()
      expect(frame()).not.toContain("isn't set up")
      app.unmount()
    }
  })

  it('goes first in an empty inbox, under the logo', async () => {
    const { source } = fakeInit('offer')
    const { app, frame } = open({ columns: 100, rows: 30 }, { init: source, runs: [] })
    await settle()
    const text = frame()
    for (const line of LOGO_LINES) expect(text).toContain(line.trimEnd())
    expect(text.indexOf('ReviewKit')).toBeLessThan(text.indexOf("isn't set up yet"))
    expect(text.indexOf("isn't set up yet")).toBeLessThan(text.indexOf('No reviews yet'))
    app.unmount()
  })

  it('fits an 80×24 terminal with the reviews, keeping the block over the logo', async () => {
    const { source } = fakeInit('offer')
    const { app, frame } = open({ columns: 80, rows: 24 }, { init: source })
    await settle()
    const text = frame()
    const lines = text.split('\n')
    expect(lines.length).toBeLessThanOrEqual(24)
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80)
    expect(text).toContain("isn't set up yet")
    expect(text).toContain('PR #8')
    expect(text).not.toContain('scripts check, AI judges')
    app.unmount()
  })

  it('hides it with x, for this repository, and says how to bring it back', async () => {
    const { source, calls } = fakeInit('offer')
    const { app, frame, press } = open(BIG, { init: source })
    await settle()
    const text = await press('x')
    expect(calls.hidden).toBe(1)
    expect(text).not.toContain("isn't set up yet")
    expect(text).toContain('Hidden for this repository. ⚙ › Set up this repository still works.')
    // x does nothing once it is gone.
    await press('x')
    expect(calls.hidden).toBe(1)
    expect(frame()).toContain('PR #7')
    app.unmount()
  })

  it('gives the reviews the room on a short terminal: no block, and x hides nothing', async () => {
    const { source, calls } = fakeInit('offer')
    const { app, frame, press } = open({ columns: 40, rows: 10 }, { init: source })
    await settle()
    expect(frame()).not.toContain("isn't set up")
    expect(frame()).toContain('PR #8')
    await press('x')
    expect(calls.hidden).toBe(0)
    app.unmount()
  })

  it('says so when the choice could not be kept past this run', async () => {
    const { source, now } = fakeInit('offer')
    now.keep = false
    const { app, press } = open(BIG, { init: source })
    await settle()
    expect(await press('x')).toContain('Hidden until you quit')
    app.unmount()
  })
})

describe('the set-up screen', () => {
  it('opens with i, says what will happen, and goes back with esc', async () => {
    const { source } = fakeInit('offer')
    const { app, press } = open(BIG, { init: source })
    await settle()
    const text = await press('i')
    expect(text).toContain('Set up ReviewKit for this repository')
    expect(text).toContain('You see every file before it is written. Nothing is committed.')
    expect(text).toContain('.reviewkit/project.md')
    expect(text).toContain('.reviewkit/config.json')
    expect(text).toContain('Start Claude Code here')
    expect(text).toContain('Start Codex here')
    expect(text).toContain("I'll run it myself: copy the prompt")
    expect(text).toContain('Not now')
    expect(text).toContain('my-app · main › Set up')
    const back = await press(KEY.escape)
    expect(back).toContain("isn't set up yet")
    expect(back).toContain('PR #7')
    app.unmount()
  })

  it('keeps the choices on screen when the terminal is short', async () => {
    const { source } = fakeInit('offer')
    const { app, press } = open({ columns: 40, rows: 10 }, { init: source })
    await settle()
    const text = await press('i')
    expect(text).toContain('Start Claude Code here')
    expect(text).toContain('Not now')
    app.unmount()
  })

  it('offers only the agents that are installed', async () => {
    const { source } = fakeInit('offer')
    const { app, press } = open(BIG, { init: source, hosts: ['codex'] })
    await settle()
    const text = await press('i')
    expect(text).not.toContain('Start Claude Code here')
    expect(text).toContain('Start Codex here')
    app.unmount()
  })

  it('starts the chosen agent in the repository with the prompt, then says what it left behind', async () => {
    const { source, calls, now } = fakeInit('offer')
    // The agent writes the notes while it has the terminal.
    const run = open(BIG, { init: source, onLaunch: () => { now.state = 'ready'; now.files = ['.reviewkit/config.json', '.reviewkit/project.md']; return undefined } })
    await settle()
    await run.press('i')
    const text = await run.press(KEY.enter)
    expect(run.launched).toEqual([{ host: 'claude', prompt: 'PROMPT(update=false)', cwd: run.root }])
    expect(calls.prepared).toBe(1)
    expect(text).toContain('Set up: config.json and project.md found in .reviewkit/. Commit them so your team shares them.')
    // Back on the inbox, with the block gone.
    expect(text).not.toContain("isn't set up yet")
    expect(text).toContain('PR #7')
    run.app.unmount()
  })

  it('starts Codex with the second choice', async () => {
    const { source } = fakeInit('offer')
    const run = open(BIG, { init: source })
    await settle()
    await run.press('i', KEY.down, KEY.enter)
    expect(run.launched.map((one) => one.host)).toEqual(['codex'])
    run.app.unmount()
  })

  it('keeps the block, and says nothing was written, when the agent leaves nothing behind', async () => {
    const { source } = fakeInit('offer')
    const run = open(BIG, { init: source })
    await settle()
    await run.press('i')
    const text = await run.press(KEY.enter)
    expect(text).toContain('Nothing was written. i tries again.')
    expect(text).toContain("isn't set up yet")
    run.app.unmount()
  })

  it('says why when the agent could not start', async () => {
    const { source } = fakeInit('offer')
    const run = open(BIG, { init: source, onLaunch: () => 'could not start claude: ENOENT' })
    await settle()
    await run.press('i')
    expect(await run.press(KEY.enter)).toContain('could not start claude: ENOENT')
    run.app.unmount()
  })

  it('copies the prompt for you to paste, and starts nothing', async () => {
    const { source } = fakeInit('offer')
    const run = open(BIG, { init: source })
    await settle()
    await run.press('i', KEY.down, KEY.down)
    const text = await run.press(KEY.enter)
    expect(run.copied).toEqual(['PROMPT(update=false)'])
    expect(run.launched).toEqual([])
    expect(text).toContain('Copied. Paste it into Claude or Codex in this repository.')
    run.app.unmount()
  })

  it('"Not now" goes back and leaves the offer', async () => {
    const { source, calls } = fakeInit('offer')
    const run = open(BIG, { init: source })
    await settle()
    await run.press('i', KEY.down, KEY.down, KEY.down)
    const text = await run.press(KEY.enter)
    expect(run.launched).toEqual([])
    expect(calls.hidden).toBe(0)
    expect(text).toContain("isn't set up yet")
    run.app.unmount()
  })

  it('does nothing with i when nothing can set the repository up here', async () => {
    const { app, press } = open(BIG, {})
    await settle()
    expect(await press('i')).toContain('can\'t be done from here')
    app.unmount()
  })
})

describe('the ⚙ menu entry', () => {
  it('has "Set up this repository" while it is not set up, even after you hid the offer', async () => {
    const { source } = fakeInit('hidden')
    const run = open(BIG, { init: source })
    await settle()
    const menu = await run.press(',')
    expect(menu).toContain('Set up this repository')
    expect(menu).toContain('notes and config')
    const screen = await run.press('i')
    expect(screen).toContain('Set up ReviewKit for this repository')
    run.app.unmount()
  })

  it('becomes "Update the setup" once it is set up, and starts the agent as an update', async () => {
    const { source, calls } = fakeInit('ready')
    const run = open(BIG, { init: source })
    await settle()
    const menu = await run.press(',')
    expect(menu).toContain('Update the setup')
    expect(menu).not.toContain('Set up this repository')
    const screen = await run.press('i')
    expect(screen).toContain('Update the ReviewKit setup')
    expect(screen).toContain('Cancel')
    const back = await run.press(KEY.enter)
    expect(calls.prompts).toEqual([true])
    expect(run.launched[0]!.prompt).toBe('PROMPT(update=true)')
    expect(back).toContain('Back from Claude Code.')
    run.app.unmount()
  })

  it('is greyed out where nothing can set the repository up', async () => {
    const run = open(BIG, {})
    await settle()
    const menu = await run.press(',')
    expect(menu).toMatch(/Set up this repository.*can't be read here/)
    run.app.unmount()
  })
})

describe('the init source', () => {
  let dir: string
  let restore: () => void
  let root: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rk-init-offer-'))
    restore = useEnv({ REVIEWKIT_CONFIG_DIR: join(dir, 'config') })
    root = seedGit(join(dir, 'repo')).root
  })
  afterEach(() => {
    restore()
    rmSync(dir, { recursive: true, force: true })
  })

  it('offers while .reviewkit/ has neither file, and is ready with either one', () => {
    const init = openInit(root)
    expect(init.state()).toBe('offer')
    expect(init.files()).toEqual([])
    mkdirSync(join(root, '.reviewkit'))
    writeFileSync(join(root, '.reviewkit', 'project.md'), '# notes\n')
    expect(init.state()).toBe('ready')
    expect(init.files()).toEqual([join('.reviewkit', 'project.md')])
    writeFileSync(join(root, '.reviewkit', 'config.json'), '{}\n')
    expect(init.files()).toEqual([join('.reviewkit', 'config.json'), join('.reviewkit', 'project.md')])
  })

  it('remembers don\'t ask again for this repository, across runs, and for no other', () => {
    expect(openInit(root).hide()).toBe(true)
    expect(openInit(root).state()).toBe('hidden')
    const saved = JSON.parse(readFileSync(initOfferPath(), 'utf8')) as { hidden: Record<string, string> }
    expect(Object.keys(saved.hidden)).toHaveLength(1)
    // Another repository is still offered.
    const other = seedGit(join(dir, 'other'))
    other.git('remote', 'set-url', 'origin', 'https://github.com/someone/else.git')
    expect(openInit(other.root).state()).toBe('offer')
    // Set up wins over hidden: the files are what counts.
    mkdirSync(join(root, '.reviewkit'))
    writeFileSync(join(root, '.reviewkit', 'config.json'), '{}\n')
    expect(openInit(root).state()).toBe('ready')
  })

  it('keeps going for this run when the config folder cannot be written', () => {
    // The config folder is a file: nothing can be created under it.
    writeFileSync(join(dir, 'blocked'), 'x')
    const init = openInit(root, { ...process.env, REVIEWKIT_CONFIG_DIR: join(dir, 'blocked', 'config') })
    expect(init.hide()).toBe(false)
    expect(init.state()).toBe('hidden')
    expect(openInit(root, { ...process.env, REVIEWKIT_CONFIG_DIR: join(dir, 'blocked', 'config') }).state()).toBe('offer')
  })

  it('reads the files again, so a setup done in another terminal ends the offer', async () => {
    const { source, now } = fakeInit('offer')
    const run = open(BIG, { init: source })
    await settle()
    expect(run.frame()).toContain("isn't set up yet")
    now.state = 'ready'
    // Opening and leaving a review reads the state again.
    await run.press('j', KEY.enter, KEY.escape)
    expect(run.frame()).not.toContain("isn't set up yet")
    run.app.unmount()
  })

  it('keeps a damaged file aside when it saves, and never overwrites one it cannot read', () => {
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(initOfferPath(), '{not json')
    expect(openInit(root).hide()).toBe(true)
    expect(readFileSync(`${initOfferPath()}.damaged`, 'utf8')).toBe('{not json')
    expect(openInit(root).state()).toBe('hidden')
    // A file that is a folder can't be read: nothing is written over it, and no temporary file is left.
    rmSync(initOfferPath())
    mkdirSync(initOfferPath())
    expect(openInit(root).hide()).toBe(false)
    expect(readdirSync(join(dir, 'config')).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('reads a damaged file as "never said", and gives the same prompt as reviewkit init', () => {
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(initOfferPath(), '{not json')
    const init = openInit(root)
    expect(init.state()).toBe('offer')
    expect(init.prompt(false)).toBe(initPrompt({ update: false, repo: root }))
    expect(init.prompt(true)).toBe(initPrompt({ update: true, repo: root }))
  })
})
