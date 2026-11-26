/**
 * The start wizard's model (#124): what a person picks (target, purpose,
 * level, and the advanced options), checked and turned into the arguments of
 * `reviewkit run start`. Pure: no terminal, no git, no database.
 *
 * The wizard never builds a shell line. It runs the CLI with `startArgv`'s
 * array, so nothing typed is ever parsed by a shell, and `commandLine` only
 * shows that array, quoted, so it can be copied into a shell as it is.
 */
import { LEVELS, levelName, type ReviewLevel } from '../review/depth'
import { excludeProblem } from '../review/paths'
import { parseRunId } from '../review/runs'
import { formatAmount } from '../review/rates'
import { parseRange } from '../review/start-target'
import { NEEDS_RUNNING_THE_APP, TESTING_NAME, TESTING_PURPOSE, testingOptionProblem } from '../review/testing'
import { DEFAULT_PURPOSE, PURPOSES, purposeDefinition, startLevels, type BuiltInPurpose } from '../review/profiles'
import { UNSTATED_LEVEL } from '../review/start-routing'
import { safeText } from './model'
import type { LevelEstimate } from './start-preview'

/** What to review, as `run start` takes it: a PR, one commit, a range, or the working tree (or only what is staged). */
export type TargetChoice =
  | { kind: 'pr'; pr: number }
  | { kind: 'commit'; rev: string }
  | { kind: 'range'; range: string }
  | { kind: 'uncommitted'; staged: boolean; intent?: string }

/** What the run is for: a purpose's name, as profiles.ts has it. */
export type Purpose = BuiltInPurpose
/** What to do when a run is already going for the same head: refuse (run start's default), join it, or replace it. */
export type Existing = 'refuse' | 'join' | 'replace'

export interface StartChoice {
  target: TargetChoice
  /** 'auto' passes no level flag: routing picks it, as run start does. */
  level: 'auto' | ReviewLevel
  purpose: Purpose
  full: boolean
  existing: Existing
  exclude: string[]
}

/** The commands the wizard runs, by COMMAND_REGISTRY name. Only commands a person types (`audience: 'user'`); a test checks it. */
export const WIZARD_ACTIONS = [
  { command: 'run start', does: 'start the run the wizard shows' },
] as const

/** A value typed into the wizard that can't go into the command, and why; undefined when it can. */
export type Problem = string | undefined

const MAX_VALUE = 200
/** Characters a git revision is spelled with here: names, paths, `~`, `^`, `@{…}`. No space, quote or shell character. */
const REV = /^[A-Za-z0-9._/~^@{}+:-]+$/

/** Text with anything a terminal or a shell would read as more than text: control and invisible characters, escapes. */
const hasControl = (value: string) => safeText(value) !== value || /[\u0000-\u001F\u007F-\u009F]/.test(value)

/** The checks every typed value gets: present, one line, no control characters, and never read as a flag. */
function plainProblem(value: string, what: string): Problem {
  if (!value) return `${what} is empty`
  if (value.length > MAX_VALUE) return `${what} is longer than ${MAX_VALUE} characters`
  if (hasControl(value)) return `${what} has control or invisible characters`
  if (value.startsWith('-')) return `${what} can't start with "-": it would be read as a flag`
  return undefined
}

export function prProblem(value: string): Problem {
  return /^[1-9]\d{0,8}$/.test(value) ? undefined : 'a PR is a number, such as 42'
}

export function revProblem(value: string, what = 'a commit'): Problem {
  return plainProblem(value, what) ?? (REV.test(value) ? undefined : `${what} is a revision such as abc1234, HEAD~1 or origin/main, with no spaces or quotes`)
}

export function rangeProblem(value: string): Problem {
  const plain = plainProblem(value, 'a range')
  if (plain) return plain
  const ends = parseRange(value)
  if (!ends) return 'a range is <base>..<head>, such as origin/main..HEAD'
  return revProblem(ends.from, 'its base') ?? revProblem(ends.to, 'its head')
}

/** The one line `--intent` takes. Empty is fine here: it means no intent, and only Lite runs. */
export function intentProblem(value: string): Problem {
  if (!value.trim()) return undefined
  return plainProblem(value.trim(), 'the intent') ?? (/[\r\n]/.test(value) ? 'the intent is one line' : undefined)
}

export function excludeGlobProblem(value: string): Problem {
  return plainProblem(value, 'the glob') ?? (/\s/.test(value) ? 'the glob has a space: add one pattern at a time' : excludeProblem(value))
}

const isUnstated = (target: TargetChoice) => target.kind === 'uncommitted' && !target.intent

/** Why this level can't be picked for this target and purpose, or undefined: the levels run start takes for them (profiles.ts, start-routing.ts). */
export function levelProblem(level: 'auto' | ReviewLevel, target: TargetChoice, purpose: Purpose): Problem {
  if (level === 'auto') return undefined
  const levels = startLevels(purpose)
  if (!levels.includes(level)) return `${purposeText(purpose)} runs at ${levels.map(levelName).join(', or ')}`
  if (isUnstated(target) && level !== UNSTATED_LEVEL) return `uncommitted work without an intent runs at ${levelName(UNSTATED_LEVEL)} only: give a one-line intent with the target`
  return undefined
}

/** Why QA can't be picked: the project can't run the app (testing.ts's message), or the target has no intent. */
export function qaProblem(runsApp: boolean, target: TargetChoice | undefined): Problem {
  if (!runsApp) return NEEDS_RUNNING_THE_APP.replace(/^reviewkit run start: /, '')
  if (target && isUnstated(target)) return `${TESTING_NAME} on uncommitted work needs a one-line intent: it tests against a stated intent`
  return undefined
}

/** Why a purpose can't be picked for this target in this project, or undefined. */
export function purposeProblem(purpose: Purpose, runsApp: boolean, target: TargetChoice | undefined): Problem {
  return purpose === TESTING_PURPOSE ? qaProblem(runsApp, target) : undefined
}

/** What the wizard says about each purpose. */
const PURPOSE_DETAILS: Record<Purpose, { label: string; details: string }> = {
  [DEFAULT_PURPOSE]: { label: 'Code review', details: 'Problems in the code: findings ready to paste as PR comments.' },
  [TESTING_PURPOSE]: { label: TESTING_NAME, details: 'Plans test cases, tries the riskiest on a private copy of the app, and leaves a checklist for what only a person can check. No code review.' },
}

/** The purposes the wizard offers, in order, each disabled with why when it can't be picked. */
export function purposeOptions(runsApp: boolean, target: TargetChoice | undefined): { id: Purpose; label: string; details: string[]; disabled?: string }[] {
  return PURPOSES.map((purpose) => {
    const problem = purposeProblem(purpose, runsApp, target)
    return { id: purpose, label: PURPOSE_DETAILS[purpose].label, details: [PURPOSE_DETAILS[purpose].details], ...(problem ? { disabled: problem } : {}) }
  })
}

/** The purpose to fall back to when the chosen one can't be picked for a new target. */
export const purposeFor = (purpose: Purpose, runsApp: boolean, target: TargetChoice): Purpose =>
  purposeProblem(purpose, runsApp, target) ? DEFAULT_PURPOSE : purpose

export const fullProblem = (target: TargetChoice): Problem =>
  target.kind === 'pr' ? undefined : 'commits, ranges and uncommitted work are always reviewed whole'

/** The level run start gives this choice without a flag, before the diff is known: Lite for unstated uncommitted work, a purpose's own (QA's Standard). */
export function fixedLevel(target: TargetChoice, purpose: Purpose): { level: ReviewLevel; why: string } | undefined {
  if (isUnstated(target)) return { level: UNSTATED_LEVEL, why: 'uncommitted work without an intent' }
  const level = purposeDefinition(purpose).defaultLevel
  const others = startLevels(purpose).filter((other) => other !== level)
  if (level) return { level, why: `${purposeText(purpose)} runs at ${levelName(level)}${others.length ? ` unless you pick ${others.map(levelName).join(' or ')}` : ''}` }
  return undefined
}

/**
 * `reviewkit run start`'s arguments for this choice, as an array for
 * execFile: `['run', 'start', …]`. Throws when a value fails its check or the
 * combination is one run start refuses, so nothing unchecked reaches the CLI.
 */
export function startArgv(choice: StartChoice): string[] {
  const { target, level, purpose, full, existing, exclude } = choice
  const fail = (problem: string): never => { throw new Error(`can't start: ${problem}`) }
  const check = (problem: Problem) => { if (problem) fail(problem) }
  const argv = ['run', 'start']
  switch (target.kind) {
    case 'pr':
      check(prProblem(String(target.pr)))
      argv.push(String(target.pr))
      break
    case 'commit':
      check(revProblem(target.rev))
      argv.push('--commit', target.rev)
      break
    case 'range':
      check(rangeProblem(target.range))
      argv.push('--range', target.range)
      break
    case 'uncommitted':
      argv.push('--uncommitted')
      if (target.staged) argv.push('--staged')
      if (target.intent !== undefined) {
        check(intentProblem(target.intent))
        if (target.intent.trim()) argv.push('--intent', target.intent.trim())
      }
      break
    default:
      fail('unknown target')
  }
  if (level !== 'auto') {
    if (!(LEVELS as readonly string[]).includes(level)) fail(`unknown level ${String(level)}`)
    check(levelProblem(level, target, purpose))
    argv.push(`--${level}`)
  }
  const { flag } = purposeDefinition(purpose)
  if (purpose === TESTING_PURPOSE) {
    const intent = target.kind === 'uncommitted' ? target.intent?.trim() || undefined : undefined
    check(testingOptionProblem({ level: level === 'auto' ? undefined : level, startsAt: startLevels(TESTING_PURPOSE), uncommitted: target.kind === 'uncommitted', intent }))
  }
  if (flag) argv.push(`--${flag}`)
  if (full) {
    check(fullProblem(target))
    argv.push('--full')
  }
  if (existing === 'join') argv.push('--join')
  else if (existing === 'replace') argv.push('--replace')
  for (const glob of exclude) {
    check(excludeGlobProblem(glob))
    argv.push('--exclude', glob)
  }
  // Belt and braces: whatever the checks above allow, nothing typed can pass for a flag.
  for (const [i, arg] of argv.entries()) {
    const isValue = i >= 2 && !/^--[a-z-]+$/.test(arg)
    if (isValue && arg.startsWith('-')) fail(`${JSON.stringify(arg)} would be read as a flag`)
  }
  return argv
}

/** An argument as a POSIX shell reads it: bare when it is plain, else in single quotes. */
export function shellQuote(arg: string): string {
  // `~` and `^` are quoted too (zsh's EXTENDED_GLOB reads them), and a leading `=` (zsh's `=cmd` expansion).
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) && !arg.startsWith('=') ? arg : `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * A command cut into rows of `width` characters, every character kept: no
 * space collapsed, nothing added, so the rows joined are the command.
 */
export function commandRows(command: string, width: number): string[] {
  const size = Math.max(1, width)
  const rows: string[] = []
  for (let at = 0; at < command.length; at += size) rows.push(command.slice(at, at + size))
  return rows.length ? rows : ['']
}

/** The exact command the wizard runs, as a person would type it. */
export const commandLine = (argv: string[]): string => ['reviewkit', ...argv].map(shellQuote).join(' ')

/** The run `run start` started or joined, from its first line (`PR #7 → run 7-2, workspace …`), or undefined. */
export function startedRun(stdout: string): { id: string; joined: boolean } | undefined {
  const match = /→ (joined )?run (\S+?), workspace /.exec(stdout)
  return match && parseRunId(match[2]) ? { id: match[2], joined: Boolean(match[1]) } : undefined
}

/** The target in a few words, before the preview names it. */
export function targetText(target: TargetChoice): string {
  switch (target.kind) {
    case 'pr': return `PR #${target.pr}`
    case 'commit': return `commit ${target.rev}`
    case 'range': return `range ${target.range}`
    case 'uncommitted': return `${target.staged ? 'staged' : 'uncommitted'} changes${target.intent?.trim() ? `: "${target.intent.trim()}"` : ''}`
  }
}

export const levelText = (level: 'auto' | ReviewLevel): string => (level === 'auto' ? 'Automatic' : levelName(level))
export const purposeText = (purpose: Purpose): string => purposeDefinition(purpose).label ?? 'code review'

/**
 * What to do once `run start` has made the run. It only sets the run up: an
 * agent drives its stages, in Claude Code or Codex, and asks the questions
 * along the way (confirmation, the budget, the hand-off). The review skill
 * takes over a run nobody owns when asked to resume it (references/resume.md).
 */
export function nextSteps(id: string, { waiting }: { waiting?: boolean } = {}): string[] {
  return [
    `Run ${id} is set up, and nothing reviews it yet: an agent session does the review. In the repository, ask your agent to resume it:`,
    ...resumeLines(id),
    ...(waiting ? ['The run waits for you to confirm its estimate: the agent asks before any stage begins.'] : []),
    'Run progress follows it here while the agent works. To cancel it instead: reviewkit run cancel ' + id,
  ]
}

/**
 * How to hand a run back to an agent: the line to give it in Claude Code and
 * in Codex. Resuming is the review skill's (an agent command), so the TUI
 * only shows and copies this.
 */
export function resumeLines(id: string): string[] {
  return [
    `  Claude Code: /reviewkit:review resume run ${id}   (/review with a manual install)`,
    `  Codex: $review resume run ${id}`,
  ]
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.max(1, Math.round(n / 1e3))}k`)

/** A level's estimate on one line: the input tokens, what they rest on, the amount when rates are set, and whether run start asks first. */
export function estimateText(estimate: LevelEstimate): string {
  const basis = estimate.basis === 'total' && !estimate.samples ? 'a rough guess' : `${estimate.samples} past review${estimate.samples === 1 ? '' : 's'}`
  const cost = estimate.cost?.amount != null ? ` · ~${formatAmount(estimate.cost.amount)} ${estimate.cost.currency}` : ''
  return `~${tokens(estimate.inputTokens)} tokens · ${basis}${cost}${estimate.confirm ? ' · asks first' : ''}`
}
