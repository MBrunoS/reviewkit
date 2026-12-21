// The New review popup's command (start.ts): every choice is checked as run start's argument array,
// every typed value is checked first, and nothing typed can become a flag. The CLI's own
// parser reads each array back, and a shell reads the shown command back to the same array.
// What New review runs is driveStartArgv's `reviewkit run start …`, then `run drive` on the
// run it set up (#161).
import { spawnSync } from 'node:child_process'
import { COMMAND_REGISTRY, parseCommand, RUN_COMMANDS } from '../../../scripts/review/cli'
import {
  commandLine, estimateText, excludeGlobProblem, shellQuote, intentProblem, levelProblem, prProblem, qaProblem, rangeProblem, revProblem,
  driveStartArgv, QA_AT_DEEP, startArgv, startedRun, WIZARD_ACTIONS, type StartChoice,
} from '../../../scripts/tui/start'

const choice = (over: Partial<StartChoice> = {}): StartChoice => ({
  target: { kind: 'pr', pr: 7 }, level: 'auto', purpose: 'review', full: false, existing: 'refuse', exclude: [], ...over,
})
/** What `reviewkit run start` makes of the array: its own parser, as cli.ts runs it. */
const parsed = (argv: string[]) => {
  expect(argv.slice(0, 2)).toEqual(['run', 'start'])
  return parseCommand(RUN_COMMANDS.start, argv.slice(2))
}

/** Values refused everywhere, the free-text intent included: flags, control and invisible characters, too long. */
const NEVER = ['--replace', '-h', '--help', '--exclude=x', '-', '--', 'a\nb', 'a\u001B[31m', 'zero\u200Bwidth', 'x'.repeat(201)]
/** Values no revision, PR or glob has; the intent may hold them, as one argument no shell reads. */
const NOT_A_NAME = ['', 'a b', "x'; rm -rf ~", '$(touch PWNED)', '`id`']

describe('the run start command', () => {
  it('builds each target, level, purpose and advanced option as run start reads them', () => {
    expect(startArgv(choice())).toEqual(['run', 'start', '7'])
    expect(parsed(startArgv(choice({ level: 'deep', full: true, existing: 'join', exclude: ['vendor/**', 'fixtures/'] })))).toEqual({
      positionals: ['7'], values: { deep: true, full: true, join: true, exclude: ['vendor/**', 'fixtures/'] },
    })
    expect(parsed(startArgv(choice({ target: { kind: 'commit', rev: 'HEAD~1' }, existing: 'replace' })))).toEqual({
      positionals: [], values: { commit: 'HEAD~1', replace: true },
    })
    expect(parsed(startArgv(choice({ target: { kind: 'stack', pr: 14 }, level: 'standard' })))).toEqual({
      positionals: [], values: { stack: '14', standard: true },
    })
    expect(() => startArgv(choice({ target: { kind: 'stack', pr: 14 }, full: true }))).toThrow('always reviewed whole')
    expect(parsed(startArgv(choice({ target: { kind: 'range', range: 'origin/main..HEAD' }, level: 'lite' })))).toEqual({
      positionals: [], values: { range: 'origin/main..HEAD', lite: true },
    })
    expect(parsed(startArgv(choice({ target: { kind: 'uncommitted', staged: true, intent: '  Retry saves once ' }, level: 'standard', purpose: 'testing' })))).toEqual({
      positionals: [], values: { uncommitted: true, staged: true, intent: 'Retry saves once', standard: true, qa: true },
    })
    // An empty intent is no intent: Lite only.
    expect(startArgv(choice({ target: { kind: 'uncommitted', staged: false, intent: '' } }))).toEqual(['run', 'start', '--uncommitted'])
  })

  it('refuses what run start would refuse', () => {
    expect(() => startArgv(choice({ target: { kind: 'commit', rev: 'HEAD' }, full: true }))).toThrow(/always reviewed whole/)
    expect(() => startArgv(choice({ purpose: 'testing', level: 'lite' }))).toThrow(/QA runs at Standard, or Deep/)
    expect(() => startArgv(choice({ target: { kind: 'uncommitted', staged: false }, level: 'deep' }))).toThrow(/Lite only/)
    expect(() => startArgv(choice({ target: { kind: 'uncommitted', staged: false }, purpose: 'testing' }))).toThrow(/needs --intent/)
    expect(() => startArgv(choice({ level: 'quick' as never }))).toThrow(/unknown level/)
    expect(() => startArgv(choice({ target: { kind: 'pr', pr: 0 } }))).toThrow(/a PR is a number/)
    expect(() => startArgv(choice({ target: { kind: 'pr', pr: 1.5 } }))).toThrow(/a PR is a number/)
  })

  it.each([...NEVER, ...NOT_A_NAME])('never lets a typed value through as a flag or anything else: %j', (value) => {
    expect(revProblem(value)).toBeDefined()
    expect(rangeProblem(`${value}..HEAD`)).toBeDefined()
    expect(rangeProblem(`HEAD..${value}`)).toBeDefined()
    expect(prProblem(value)).toBeDefined()
    expect(() => startArgv(choice({ target: { kind: 'commit', rev: value } }))).toThrow(/can't start/)
    expect(() => startArgv(choice({ target: { kind: 'range', range: `${value}..HEAD` } }))).toThrow(/can't start/)
    // A glob may hold a backtick or a dollar sign: it is one argument, matched against paths, never run.
    if (NEVER.includes(value) || !value || /\s/.test(value)) {
      expect(excludeGlobProblem(value)).toBeDefined()
      expect(() => startArgv(choice({ exclude: [value] }))).toThrow(/can't start/)
    } else {
      expect(parsed(startArgv(choice({ exclude: [value] }))).values.exclude).toEqual([value])
    }
    if (NEVER.includes(value)) {
      expect(intentProblem(value)).toBeDefined()
      expect(() => startArgv(choice({ target: { kind: 'uncommitted', staged: false, intent: value } }))).toThrow(/can't start/)
    }
  })

  it('keeps an intent with quotes and shell characters as one argument, never read by a shell', () => {
    const intent = `Don't save twice; $(id) "quoted" & more`
    expect(intentProblem(intent)).toBeUndefined()
    const argv = startArgv(choice({ target: { kind: 'uncommitted', staged: false, intent }, level: 'standard' }))
    expect(parsed(argv).values.intent).toBe(intent)
  })

  it('shows the command so that a shell reads it back to the same arguments', () => {
    const argv = startArgv(choice({ target: { kind: 'uncommitted', staged: false, intent: `Don't save twice; $(id) "q" \\ ~ *` }, level: 'standard', exclude: ['vendor/**', 'a,b/*.ts'] }))
    const line = commandLine(argv)
    expect(line).toBe(`reviewkit run start --uncommitted --intent 'Don'\\''t save twice; $(id) "q" \\ ~ *' --standard --exclude 'vendor/**' --exclude 'a,b/*.ts'`)
    const shell = spawnSync('sh', ['-c', `set -- ${line.replace(/^reviewkit /, '')}; printf '%s\\0' "$@"`], { encoding: 'utf8' })
    expect(shell.stdout.split('\0').slice(0, -1)).toEqual(argv)
  })

  it('quotes what zsh would expand: ~ and ^ (EXTENDED_GLOB) and a leading =', () => {
    expect(shellQuote('HEAD~1')).toBe("'HEAD~1'")
    expect(shellQuote('HEAD^')).toBe("'HEAD^'")
    expect(shellQuote('origin/main..HEAD')).toBe('origin/main..HEAD')
    expect(shellQuote('=ls')).toBe("'=ls'")
    expect(shellQuote('--standard')).toBe('--standard')
    const argv = startArgv(choice({ target: { kind: 'range', range: 'HEAD~2..HEAD^' } }))
    expect(commandLine(argv)).toBe("reviewkit run start --range 'HEAD~2..HEAD^'")
  })

  it('runs only commands a person types', () => {
    for (const { command } of WIZARD_ACTIONS) {
      expect(COMMAND_REGISTRY.find((entry) => entry.name === command)?.audience, command).toBe('user')
    }
  })

  it('runs any target run start takes, with the host that drives it pinned, and QA only at Standard (#161, #185)', () => {
    expect(driveStartArgv(choice())).toEqual(['run', 'start', '7'])
    expect(parsed(driveStartArgv(choice({ level: 'deep', full: true }), 'codex'))).toEqual({ positionals: ['7'], values: { deep: true, full: true, host: 'codex' } })
    for (const target of [{ kind: 'commit', rev: 'HEAD' }, { kind: 'range', range: 'HEAD~2..HEAD' }, { kind: 'uncommitted', staged: false }] as const) {
      expect(driveStartArgv(choice({ target }), 'claude')).toEqual([...startArgv(choice({ target })), '--host', 'claude'])
    }
    expect(driveStartArgv(choice({ purpose: 'testing', level: 'standard' }))).toEqual(['run', 'start', '7', '--standard', '--qa'])
    expect(driveStartArgv(choice({ purpose: 'testing' }), 'codex')).toEqual(['run', 'start', '7', '--qa', '--host', 'codex'])
    expect(() => driveStartArgv(choice({ purpose: 'testing', level: 'deep' }))).toThrow(QA_AT_DEEP)
    // run start's own checks come first.
    expect(() => driveStartArgv(choice({ target: { kind: 'pr', pr: 0 } }))).toThrow(/a PR is a number/)
  })

  it('reads the run run start set up from what it printed', () => {
    expect(startedRun('PR #7 → run 7-3, workspace .review/pr-7-run-3\n  Review level: deep (…)\n  To run it: reviewkit run drive 7-3')).toBe('7-3')
    expect(startedRun('commit 0123456789ab → run commit-0123456789ab-1, workspace .review/x')).toBe('commit-0123456789ab-1')
    expect(startedRun('PR #7 → joined run 7-2, workspace .review/pr-7-run-2')).toBe('7-2')
    expect(startedRun('No commits since run 7-2: …')).toBeUndefined()
  })

  it('says which levels, and QA, a choice rules out', () => {
    const unstated = { kind: 'uncommitted', staged: false } as const
    expect(levelProblem('auto', unstated, 'review')).toBeUndefined()
    expect(levelProblem('lite', unstated, 'review')).toBeUndefined()
    expect(levelProblem('standard', unstated, 'review')).toMatch(/Lite only/)
    expect(levelProblem('lite', { kind: 'pr', pr: 7 }, 'testing')).toMatch(/QA runs at Standard/)
    expect(qaProblem(false, undefined)).toMatch(/^--qa needs a "## Running the app" section in \.reviewkit\/project\.md/)
    expect(qaProblem(true, unstated)).toMatch(/needs a one-line intent/)
    expect(qaProblem(true, { kind: 'pr', pr: 7 })).toBeUndefined()
  })

  it('puts an estimate on one line', () => {
    expect(estimateText({ level: 'deep', inputTokens: 412_000, basis: 'total', samples: 0, usual: null, confirm: false, why: null })).toBe('~412k tokens · a rough guess')
    expect(estimateText({
      level: 'deep', inputTokens: 2_350_000, basis: 'stages', samples: 3, usual: null, confirm: true, why: 'x',
      cost: { amount: 4.5, currency: 'USD', unavailable: null },
    })).toBe('~2.4M tokens · 3 past reviews · ~4.50 USD · asks first')
  })
})
