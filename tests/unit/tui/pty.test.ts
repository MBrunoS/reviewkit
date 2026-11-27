// The built TUI in a real pseudo-terminal (pty-driver.py): it takes the alternate screen and
// gives it back on q and on Ctrl-C with the terminal modes restored, hands the terminal to
// $EDITOR and takes it back, and draws no colour with NO_COLOR. Runs dist/, like bin/reviewkit.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codeReview, hostileReview, INJECTED } from './fixtures'
import { helpText } from '../../../scripts/review/cli'
import { makeRepo, seedActive, seedRun } from './seed'
import { edit, GIT_ENV, LIST, seedGit, TASK } from './git-seed'
import { RUN_START_WAITING } from '../../../scripts/tui/start-preview'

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
  it('opens on Home on the alternate screen, enter opens the latest review, and q leaves', () => {
    const result = drive(['ui'], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Request changes' }, { sleep: 0.2 }, { send: 'q' }])
    leftCleanly(result)
  })

  it('restores the terminal on Ctrl-C', () => {
    const result = drive(['ui', '7'], [{ wait: 'Blockers' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: '\u0003' }])
    leftCleanly(result)
  })

  it('opens with plain reviewkit in a terminal', () => {
    leftCleanly(drive([], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.2 }, { send: 'q' }]))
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
    leftCleanly(drive(['ui'], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.2 }, { send: 'q' }], { CI: 'true' }))
  })

  it('sends no escape sequence from review text to the terminal', () => {
    seedRun(env.REVIEWKIT_STATE_DB!, root, hostileReview(), { head: 'h2' })
    for (const extra of [{}, { NO_COLOR: '1' }]) {
      const result = drive(['ui'], [
        { wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Tenant' }, { sleep: 0.2 }, { send: '\r' }, { sleep: 0.3 }, { send: '2' }, { wait: 'Guide' }, { sleep: 0.1 }, { send: 'q' },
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
      { wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: 'e' },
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
    const result = drive(['ui'], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.2 }, { send: 'e' }, { wait: 'EDITOR-RAN' }, { wait: 'opened src/task.ts:1' }, { send: 'q' }], { EDITOR: editor })
    leftCleanly(result)
    expect(readFileSync(args, 'utf8').split('\n').slice(0, 2)).toEqual(['+1', join(root, 'src', 'task.ts')])
  })

  it('draws no colour with NO_COLOR, and colour without it', () => {
    const plain = drive(['ui'], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.3 }, { send: 'q' }], { NO_COLOR: '1' })
    leftCleanly(plain)
    expect(colours(plain.output)).toBe(0)
    // The selection still shows, as a glyph.
    expect(plain.output).toContain('›')
    const coloured = drive(['ui'], [{ wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: '3' }, { wait: 'Blockers' }, { sleep: 0.3 }, { send: 'q' }])
    expect(colours(coloured.output)).toBeGreaterThan(0)
  })

  it('follows an active run as the CLI moves its stages, redrawing only what changed', () => {
    // An agent session holds it, so the screen shows what comes next rather than "Not started", and the CLI moves its stages as that session.
    const session = randomUUID()
    const run = seedActive(env.REVIEWKIT_STATE_DB!, root, { head: 'h5', revertCheck: false, session })
    const cli = (...args: string[]) => ({ exec: [process.execPath, '--disable-warning=ExperimentalWarning', bundle, ...args] })
    const result = drive(['ui', run.id], [
      { wait: 'Next: plan, explain' }, { sleep: 2.2 },
      cli('stage', 'begin', run.id, 'plan'),
      { wait: 'Running plan' }, { sleep: 1.2 },
      cli('stage', 'skip', run.id, 'nearby', '--reason', 'not needed here'),
      { wait: 'not needed here' }, { sleep: 0.3 }, { send: 'q' },
    ], { REVIEWKIT_SESSION: session })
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

  it('selects starting a review on Home where there is none yet, starts the run it shows, and leaves cleanly', () => {
    const fresh = seedGit(join(dir, 'fresh'))
    fresh.put('src/task.ts', edit(TASK, [2]))
    const extra = { ...GIT_ENV, PATH: `${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db') }
    const result = drive([], [
      { wait: 'No reviews here yet' }, { sleep: 0.2 }, { send: '\r' },
      { wait: '(found)' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: 'j' }, { sleep: 0.1 }, { send: '\r' }, { wait: 'Only what is staged' }, { sleep: 0.2 }, { send: '\r' }, { wait: 'What it is for' }, { send: 'Retry saves' }, { sleep: 0.1 }, { send: '\r' },
      { wait: 'Code review, or QA?' }, { send: '\r' }, { wait: 'Automatic → Lite' }, { send: '\r' },
      { wait: 'Ready to start' }, { sleep: 0.2 }, { send: '\r' },
      { wait: 'Started run uncommitted-' }, { sleep: 0.2 }, { send: 'q' },
    ], extra, fresh.root)
    leftCleanly(result)
    expect(result.output).toContain('$review resume run uncommitted-')
  })

  it('restores the terminal on Ctrl-C in the start wizard, and draws it without colour with NO_COLOR', () => {
    const fresh = seedGit(join(dir, 'fresh'))
    fresh.put('src/task.ts', edit(TASK, [2]))
    const extra = { ...GIT_ENV, PATH: `${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db'), NO_COLOR: '1' }
    const result = drive(['ui'], [{ wait: 'No reviews here yet' }, { sleep: 0.2 }, { send: '\r' }, { wait: '(found)' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: '\u0003' }], extra, fresh.root)
    leftCleanly(result)
    expect(colours(result.output)).toBe(0)
    expect(result.output).toContain('›')
  })

  it.skipIf(process.platform !== 'linux')('waits for run start after Ctrl-C, and a second Ctrl-C stops it and what it waits on, exiting 130', async () => {
    const fresh = seedGit(join(dir, 'fresh'))
    fresh.put('src/task.ts', edit(TASK, [2]))
    // Once the flag is there, git never answers, and ignores SIGTERM: only SIGKILL stops it.
    const flag = join(dir, 'flag')
    const wrap = join(dir, 'wrap')
    mkdirSync(wrap)
    const git = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    writeFileSync(join(wrap, 'git'), `#!/bin/sh\nif [ -f '${flag}' ]; then trap '' TERM; exec sleep 3600; fi\nexec '${git}' "$@"\n`, { mode: 0o755 })
    const extra = { ...GIT_ENV, PATH: `${wrap}:${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db'), RK_MARK: dir }
    const result = drive([], [
      { wait: 'No reviews here yet' }, { sleep: 0.2 }, { send: '\r' },
      { wait: '(found)' }, { sleep: 0.2 }, { send: 'j' }, { sleep: 0.1 }, { send: 'j' }, { sleep: 0.1 }, { send: '\r' }, { wait: 'Only what is staged' }, { sleep: 0.2 }, { send: '\r' }, { wait: 'What it is for' }, { send: 'Retry saves' }, { sleep: 0.1 }, { send: '\r' },
      { wait: 'Code review, or QA?' }, { send: '\r' }, { wait: 'Automatic → Lite' }, { send: '\r' },
      { wait: 'Ready to start' }, { sleep: 0.2 }, { exec: ['touch', flag] }, { send: '\r' }, { sleep: 1 },
      // Ink takes the first Ctrl-C as a key and closes; run start goes on, and the TUI says it waits.
      { send: '\u0003' }, { wait: RUN_START_WAITING }, { sleep: 0.3 },
      // With Ink gone the terminal sends SIGINT to the TUI's process group, which run start is not in.
      { send: '\u0003' },
    ], extra, fresh.root)
    expect(result.timedOut).toBeNull()
    expect(result.exit).toBe(130)
    expect(result.termiosRestored).toBe(true)
    const survivors = () => readdirSync('/proc').filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`RK_MARK=${dir}`)
      } catch {
        return false
      }
    })
    const deadline = Date.now() + 10_000
    while (survivors().length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
    expect(survivors()).toEqual([])
  }, 60_000)

  it('opens every screen on runs the CLI made, one finished and one still going, and leaves cleanly', () => {
    // Both runs come from the CLI alone, as an agent's would: run start, a finding, the report and the stages.
    const fresh = seedGit(join(dir, 'fresh'))
    const extra = { ...GIT_ENV, PATH: `${fresh.tools}:${env.PATH}`, REVIEWKIT_STATE_DB: join(dir, 'fresh.db') }
    const cli = (args: string[], input?: string) => {
      const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, ...args], { cwd: fresh.root, env: { ...env, ...extra }, encoding: 'utf8', input })
      expect(result.status, `reviewkit ${args.join(' ')}: ${result.stderr}`).toBe(0)
      return result.stdout
    }
    fresh.put('src/task.ts', edit(TASK, [2]))
    const [, finished, workspace] = /→ run ([^\s,]+), workspace (\S+)/.exec(cli(['run', 'start', '--uncommitted', '--intent', 'Retry saves once', '--lite']))!
    cli(['stage', 'begin', finished, 'report'])
    const finding = JSON.parse(cli(['finding', 'add', finished, '--json'], JSON.stringify({
      category: 'Should fix', risk: 'M', path: 'src/task.ts', startLine: 3, endLine: 3, quote: 'export const task2 = 2', rule: 'Retry safety', evidence: 'A retry can create a second task.',
    }))) as { findingId: string }
    writeFileSync(join(fresh.root, workspace, 'report-prose.json'), JSON.stringify({
      summary: "- Retries a failed save once.\n\n## How it's built\n| Change | Where | Why |\n|---|---|---|\n| Retry | `src/task.ts:3` | Intent |",
      details: { [finding.findingId]: { title: 'A retry can save the task twice', what: 'A retried save creates a second task.', reason: 'Users see duplicate tasks.', fix: 'Send an idempotency key with the save.' } },
    }))
    cli(['report', finished])
    cli(['stage', 'done', finished, 'report'])
    cli(['stage', 'begin', finished, 'finish'])
    cli(['report', finished, '--final'])
    cli(['stage', 'done', finished, 'finish'])
    fresh.put('src/list.ts', edit(LIST, [4]))
    // Started by an agent session, as an agent's run start is: its stages show what comes next.
    const going = /→ run ([^\s,]+)/.exec(cli(['run', 'start', '--uncommitted', '--intent', 'List tasks', '--lite', '--session', randomUUID()]))![1]
    expect(cli(['status'])).toContain(finished)

    const result = drive(['ui'], [
      // Home starts on its first entry; 3 opens the newest finished review.
      { wait: 'Follow the running review' }, { sleep: 0.2 }, { send: '?' }, { wait: 'Keys: Home' }, { send: '\u001B' },
      { wait: 'Follow the running review' }, { sleep: 0.1 }, { send: '3' },
      // The report. Dismiss its finding, as `finding dismiss` does.
      { wait: 'A retry can save the task twice' }, { sleep: 0.2 }, { send: '?' }, { wait: 'Keys: Review' }, { send: '\u001B' },
      { wait: 'Ask before approving' }, { send: 'd' }, { wait: 'Dismiss as' }, { send: 'n' }, { wait: 'Why' }, { send: 'dup' }, { sleep: 0.1 }, { send: '\r' }, { wait: 'dismissed' },
      // History: both runs, the one still going first.
      { send: 'r' }, { wait: 'last active first' }, { wait: 'Still going' }, { send: '?' }, { wait: 'Keys: History' }, { send: '\u001B' },
      // The review of the run still going opens on its stages.
      { wait: 'last active first' }, { send: 'k' }, { sleep: 0.1 }, { send: '\r' }, { wait: 'Next: report' },
      { send: '?' }, { wait: 'Keys: Review: stages' }, { send: '\u001B' },
      // Settings, then the doctor in its child process, then back to run progress.
      { wait: 'Next: report' }, { send: 's' }, { wait: 'Verify findings' }, { send: '?' }, { wait: 'Keys: Settings and doctor' }, { send: '\u001B' },
      { wait: 'Verify findings' }, { send: '6' }, { wait: 'to fix before a review', timeout: 60 },
      // r: history. Then the start wizard from history, and esc back out of it.
      { send: 'r' }, { wait: 'last active first' }, { send: 'n' }, { wait: 'What do you want to review?' }, { send: '?' }, { wait: 'Keys: Start a review' },
      { send: '\u001B' }, { wait: 'What do you want to review?' }, { sleep: 0.2 }, { send: '\u001B' }, { wait: 'last active first' },
      // esc: the sidebar; its first entry is Home.
      { sleep: 0.2 }, { send: '\u001B' }, { wait: 'back to the screen' }, { send: 'g' }, { sleep: 0.1 }, { send: '\r' }, { wait: 'do you want to do now?' }, { sleep: 0.2 }, { send: 'q' },
    ], extra, fresh.root)
    if (result.timedOut) console.log(result.output.slice(-3000).replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, ''))
    leftCleanly(result)
    // The dismissal went through the CLI's own code; settings and the doctor wrote no settings file.
    expect(JSON.parse(cli(['finding', 'status', finished, '--json'])).findings[0]).toMatchObject({ decision: 'dismissed' })
    expect(existsSync(env.REVIEWKIT_CONFIG_DIR!)).toBe(false)
    expect(cli(['status', going])).toContain('active')

    // `reviewkit ui <run>`: its target's review, on the stages of that run still going; x asks before cancelling it, and n leaves it.
    const named = drive(['ui', going], [
      { wait: 'Next: report' }, { sleep: 0.2 }, { send: 'x' }, { wait: 'Cancel run' }, { send: 'n' }, { wait: 'left as it is' }, { sleep: 0.1 }, { send: 'q' },
    ], extra, fresh.root)
    if (named.timedOut) console.log(named.output.slice(-3000).replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, ''))
    leftCleanly(named)
    expect(cli(['status', going])).toContain('active')
  }, 120_000)
})
