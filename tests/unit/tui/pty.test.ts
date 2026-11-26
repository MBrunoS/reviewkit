// The built TUI in a real pseudo-terminal (pty-driver.py): it takes the alternate screen and
// gives it back on q and on Ctrl-C with the terminal modes restored, hands the terminal to
// $EDITOR and takes it back, and draws no colour with NO_COLOR. Runs dist/, like bin/reviewkit.
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codeReview, hostileReview, INJECTED } from './fixtures'
import { helpText } from '../../../scripts/review/cli'
import { makeRepo, seedActive, seedRun } from './seed'
import { edit, GIT_ENV, seedGit, TASK } from './git-seed'

const clone = join(__dirname, '..', '..', '..')
const bundle = join(clone, 'dist', 'reviewkit.mjs')
const driver = join(__dirname, 'pty-driver.py')

type Step = { wait: string; timeout?: number } | { send: string } | { sleep: number } | { exec: string[] }
interface Result { exit: number | 'hung'; output: string; termiosRestored: boolean; timedOut: string | null; execFailures: unknown[]; skip?: string }

// The pty needs python3 (on every GitHub ubuntu runner) and a system with pseudo-terminals.
const python = spawnSync('python3', ['-I', '-c', 'import os, pty; os.close(os.openpty()[0])'], { encoding: 'utf8' })
const unavailable = python.error ? 'python3 is not on PATH' : python.status !== 0 ? `no pseudo-terminal: ${python.stderr.trim()}` : undefined
if (unavailable) console.warn(`skipping the TUI pty tests: ${unavailable}`)

let dir: string
let root: string
let env: NodeJS.ProcessEnv
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reviewkit-pty-'))
  root = makeRepo(join(dir, 'repo'))
  // A clean environment: no colour overrides inherited from the test runner.
  env = { PATH: process.env.PATH, HOME: dir, TERM: 'xterm-256color', REVIEWKIT_STATE_DB: join(dir, 'state.db'), REVIEWKIT_CONFIG_DIR: join(dir, 'config'), TMPDIR: dir }
  seedRun(env.REVIEWKIT_STATE_DB!, root, codeReview())
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function drive(args: string[], steps: Step[], extra: NodeJS.ProcessEnv = {}, cwd = root): Result {
  const plan = join(dir, 'plan.json')
  writeFileSync(plan, JSON.stringify({
    cmd: [process.execPath, '--disable-warning=ExperimentalWarning', bundle, ...args], cwd,
    env: { ...env, ...extra }, cols: 100, rows: 30, steps,
  }))
  const result = spawnSync('python3', ['-I', driver, plan], { encoding: 'utf8', timeout: 60_000 })
  if (result.status !== 0) throw new Error(`pty driver failed: ${result.stderr}`)
  return JSON.parse(result.stdout) as Result
}

const ALT_ON = '\u001B[?1049h'
const ALT_OFF = '\u001B[?1049l'
/** Colour SGR parameters (30-37, 90-97, 40-47, 100-107, 38/48;…) in the output. */
const colours = (output: string) => [...output.matchAll(/\u001B\[([\d;:]*)m/g)]
  .flatMap(([, params]) => params.split(/[;:]/).filter(Boolean).map(Number))
  .filter((p) => (p >= 30 && p <= 38) || (p >= 40 && p <= 48) || (p >= 90 && p <= 97) || (p >= 100 && p <= 107)).length

function leftCleanly(result: Result) {
  expect(result.timedOut).toBeNull()
  expect(result.exit).toBe(0)
  const tail = result.output.slice(result.output.lastIndexOf(ALT_ON))
  expect(result.output).toContain(ALT_ON)
  expect(tail).toContain(ALT_OFF)
  // The cursor is shown again after the last time it was hidden.
  expect(result.output.lastIndexOf('\u001B[?25h')).toBeGreaterThan(result.output.lastIndexOf('\u001B[?25l'))
  expect(result.termiosRestored).toBe(true)
}

describe.skipIf(Boolean(unavailable))('the TUI in a pseudo-terminal', () => {
  it('opens the latest review on the alternate screen and leaves it on q', () => {
    const result = drive(['ui'], [{ wait: 'Request changes' }, { sleep: 0.2 }, { send: 'q' }])
    leftCleanly(result)
  })

  it('restores the terminal on Ctrl-C', () => {
    const result = drive(['ui', '7'], [{ wait: 'Blockers' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: '\u0003' }])
    leftCleanly(result)
  })

  it('opens with plain reviewkit in a terminal', () => {
    leftCleanly(drive([], [{ wait: 'Blockers' }, { sleep: 0.2 }, { send: 'q' }]))
  })

  it('prints the help for plain reviewkit with TERM=dumb or CI set, where ui still opens', () => {
    const lastLine = helpText().split('\n').at(-1)!
    for (const extra of [{ TERM: 'dumb' }, { CI: 'true' }]) {
      const help = drive([], [{ wait: lastLine }], extra)
      expect(help.timedOut, JSON.stringify(extra)).toBeNull()
      expect(help.exit).toBe(0)
      expect(help.output).not.toContain(ALT_ON)
      expect(help.output).toContain('usage: reviewkit <command> [args]')
    }
    leftCleanly(drive(['ui'], [{ wait: 'Blockers' }, { sleep: 0.2 }, { send: 'q' }], { CI: 'true' }))
  })

  it('sends no escape sequence from review text to the terminal', () => {
    seedRun(env.REVIEWKIT_STATE_DB!, root, hostileReview(), { head: 'h2' })
    for (const extra of [{}, { NO_COLOR: '1' }]) {
      const result = drive(['ui'], [
        { wait: 'Tenant' }, { sleep: 0.2 }, { send: '\r' }, { wait: 'Fix' }, { send: '2' }, { wait: 'Guide' }, { sleep: 0.1 }, { send: 'q' },
      ], extra)
      leftCleanly(result)
      // Only the alternate screen's own sequences: nothing the review wrote.
      expect(result.output, JSON.stringify(extra)).not.toMatch(INJECTED)
      expect(result.output).toContain('click here')
      if ('NO_COLOR' in extra) expect(colours(result.output)).toBe(0)
    }
  })

  it('hands the terminal to $EDITOR at path:line and takes it back', () => {
    const args = join(dir, 'editor-args')
    const editor = join(dir, 'editor.sh')
    // The editor records its arguments and the terminal's mode, as a real editor would find it.
    writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\nstty -a >> '${args}'\necho EDITOR-RAN\n`)
    chmodSync(editor, 0o755)
    const result = drive(['ui'], [
      { wait: 'Blockers' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: 'e' },
      { wait: 'EDITOR-RAN' }, { wait: 'opened src/task.ts:12' }, { send: 'q' },
    ], { EDITOR: editor })
    leftCleanly(result)
    const [line, file, ...stty] = readFileSync(args, 'utf8').split('\n')
    expect([line, file]).toEqual(['+12', join(root, 'src', 'task.ts')])
    // Cooked mode: the editor gets line editing and echo back, not Ink's raw mode.
    expect(stty.join(' ')).toMatch(/(^|\s)icanon(\s|$)/)
    expect(stty.join(' ')).toMatch(/(^|\s)echo(\s|$)/)
    // Ink redraws the screen after the editor returns.
    // The editor got the main screen; the browser took the alternate screen back and redrew.
    const before = result.output.slice(0, result.output.indexOf('EDITOR-RAN'))
    const after = result.output.slice(result.output.indexOf('EDITOR-RAN'))
    expect(before.lastIndexOf(ALT_OFF)).toBeGreaterThan(before.lastIndexOf(ALT_ON))
    expect(after).toContain(ALT_ON)
    expect(after).toContain('Blockers')
  })

  it('gives the editor line 1 for a line that is not a number, so vi runs no command from it', () => {
    const review = codeReview()
    // The database copy isn't schema-checked when read; the editor must not trust its line.
    Object.assign(review.findings[0], { path: 'src/task.ts', startLine: '1|!touch PWNED' })
    seedRun(env.REVIEWKIT_STATE_DB!, root, review, { head: 'h2' })
    const args = join(dir, 'editor-args')
    const editor = join(dir, 'editor.sh')
    writeFileSync(editor, `#!/bin/sh\nprintf '%s\\n' "$@" > '${args}'\necho EDITOR-RAN\n`)
    chmodSync(editor, 0o755)
    const result = drive(['ui'], [{ wait: 'Blockers' }, { sleep: 0.2 }, { send: 'e' }, { wait: 'EDITOR-RAN' }, { wait: 'opened src/task.ts:1' }, { send: 'q' }], { EDITOR: editor })
    leftCleanly(result)
    expect(readFileSync(args, 'utf8').split('\n').slice(0, 2)).toEqual(['+1', join(root, 'src', 'task.ts')])
  })

  it('draws no colour with NO_COLOR, and colour without it', () => {
    const plain = drive(['ui'], [{ wait: 'Blockers' }, { sleep: 0.3 }, { send: 'q' }], { NO_COLOR: '1' })
    leftCleanly(plain)
    expect(colours(plain.output)).toBe(0)
    // The selection still shows, as a glyph.
    expect(plain.output).toContain('›')
    const coloured = drive(['ui'], [{ wait: 'Blockers' }, { sleep: 0.3 }, { send: 'q' }])
    expect(colours(coloured.output)).toBeGreaterThan(0)
  })

  it('follows an active run as the CLI moves its stages, redrawing only what changed', () => {
    const run = seedActive(env.REVIEWKIT_STATE_DB!, root, { head: 'h5', revertCheck: false })
    const cli = (...args: string[]) => ({ exec: [process.execPath, '--disable-warning=ExperimentalWarning', bundle, ...args] })
    const result = drive(['ui', run.id], [
      { wait: 'Next: plan, explain' }, { sleep: 2.2 },
      cli('stage', 'begin', run.id, 'plan'),
      { wait: 'Running plan' }, { sleep: 1.2 },
      cli('stage', 'skip', run.id, 'nearby', '--reason', 'not needed here'),
      { wait: 'not needed here' }, { sleep: 0.3 }, { send: 'q' },
    ])
    leftCleanly(result)
    expect(result.execFailures).toEqual([])
    const first = result.output.indexOf('Next: plan, explain')
    // Every update until q: the ticks of the clock, then the two stage changes.
    const updates = result.output.slice(first, result.output.indexOf('not needed here') + 'not needed here'.length)
    // Ink draws each update as one synchronized-output block; the clock ticked at least twice before plan began.
    const ticks = updates.slice(0, updates.indexOf('Running plan')).split('\u001B[?2026h').length - 1
    expect(ticks).toBeGreaterThanOrEqual(2)
    // No update cleared the screen or the scrollback: incremental rendering rewrote the changed lines only.
    expect(updates).not.toMatch(/\u001B\[[0-3]?J/)
    // A tick rewrites a few cells of a line or two, not the 30-row frame.
    const frame = result.output.slice(result.output.indexOf(ALT_ON), result.output.indexOf('\u001B[?2026l', first)).length
    for (const tick of updates.split('\u001B[?2026h').slice(1, 3)) expect(tick.length).toBeLessThan(frame / 4)
  })

  it('opens the start wizard where there is no review yet, starts the run it shows, and leaves cleanly', () => {
    const fresh = seedGit(join(dir, 'fresh'))
    fresh.put('src/task.ts', edit(TASK, [2]))
    const extra = { ...GIT_ENV, PATH: `${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db') }
    const result = drive([], [
      { wait: '(found)' }, { sleep: 0.2 }, { send: '\r' }, { wait: 'What it is for' }, { send: 'Retry saves' }, { sleep: 0.1 }, { send: '\r' },
      { wait: 'step 2/4' }, { send: '\r' }, { wait: 'Automatic → Lite' }, { send: '\r' },
      { wait: 'step 4/4' }, { sleep: 0.2 }, { send: '\r' },
      { wait: 'Started run uncommitted-' }, { sleep: 0.2 }, { send: 'q' },
    ], extra, fresh.root)
    leftCleanly(result)
    expect(result.output).toContain('$review resume run uncommitted-')
  })

  it('restores the terminal on Ctrl-C in the start wizard, and draws it without colour with NO_COLOR', () => {
    const fresh = seedGit(join(dir, 'fresh'))
    fresh.put('src/task.ts', edit(TASK, [2]))
    const extra = { ...GIT_ENV, PATH: `${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db'), NO_COLOR: '1' }
    const result = drive(['ui'], [{ wait: '(found)' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: '\u0003' }], extra, fresh.root)
    leftCleanly(result)
    expect(colours(result.output)).toBe(0)
    expect(result.output).toContain('›')
  })
})
