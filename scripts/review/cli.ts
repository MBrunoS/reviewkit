// The review CLI: its command table and how a command line runs. entry.ts
// runs it, and is what `pnpm build` bundles into dist/reviewkit.mjs, so
// importing this file (the tests do) runs nothing.
//
// Every command is a row in COMMANDS: its usage line, its options, and a lazy
// import of the module whose main() runs it. Each command loads only when it
// runs, and its flags are checked here, the same way for all of them.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import type { Args } from './args'
import { gitOk } from './proc'
import { TESTING_FLAG } from './testing'

/**
 * Who a command is for. `user` commands are the ones a person types, listed by
 * `reviewkit help`. `agent` commands are plumbing: the review skills' lifecycle
 * API and the hooks, listed by `reviewkit help agent`. Every command, and every
 * form of a command that takes a verb, has exactly one.
 */
export type Audience = 'user' | 'agent'

/**
 * One form of a command whose module takes a verb or a mode, such as
 * `finding file` or `status --record`. A command with forms has no audience of
 * its own: each form has one, so a person and an agent can share a command.
 */
interface Form {
  usage: string
  summary: string
  audience: Audience
  /** The one row `reviewkit help` gives this form and its siblings that name the same row, so the user help still fits a screen. */
  row?: HelpRow
}

/** One row of `reviewkit help` for several forms of a command (`finding file|dismiss|reopen`), or for several commands (`post|issue`). */
interface HelpRow { name: string; summary: string }

interface CommandBase {
  usage: string
  summary: string
  /** Lines printed after the usage by `--help`: the flags, grouped by concept. */
  details?: readonly string[]
  options?: NonNullable<ParseArgsConfig['options']>
  load: () => Promise<{ main: (args: Args) => void | Promise<void> }>
  /** The one row `reviewkit help` gives this command and the others that name the same row: `post|issue`. */
  row?: HelpRow
}

type Command = CommandBase & ({ audience: Audience; forms?: never } | { audience?: never; forms: Record<string, Form> })

interface CommandGroup {
  usage: string
  summary: string
  subcommands: Record<string, Command>
}

/** A command with forms: its usage and summary are theirs, joined, so they can't drift apart. */
function withForms(forms: Record<string, Form>, rest: Omit<CommandBase, 'usage' | 'summary'>): Command {
  const all = Object.values(forms)
  return { ...rest, usage: all.map((form) => form.usage).join(' | '), summary: all.map((form) => form.summary).join('; '), forms }
}

const flag = { type: 'boolean' } as const
const value = { type: 'string' } as const
const values = { type: 'string', multiple: true } as const
/** Level overrides. `--quick` stays one release as a deprecated alias for `--lite`, and no help mentions it. */
const levelFlags = { lite: flag, standard: flag, deep: flag, ultra: flag, quick: flag } as const

/** `reviewkit help`'s one row for ending a run: cancel it, or finish a delivered one. */
const END_ROW: HelpRow = { name: 'run cancel|finish', summary: 'cancel a run and keep its work, or finish a delivered one that needs nothing' }
/** Its one row for running a review yourself: set it up, then run it with your agent (#161). */
const RUN_ROW: HelpRow = { name: 'run start|drive', summary: 'set up a review of a PR, commits or your changes, then run it with your agent' }

export const RUN_COMMANDS: Record<string, Command> = {
  start: {
    usage: `run start [<pr> | --commit <rev> | --range <base>..<head> | --uncommitted [--staged] [--intent <line>]] [--lite|--standard|--deep|--ultra] [--${TESTING_FLAG}] [--full] [--join|--replace|--replace-run <run>] [--post] [--host claude|codex] [--exclude <glob>]…`,
    summary: 'set up a review of a PR, a commit, a range or uncommitted work; run drive runs it',
    audience: 'user',
    row: RUN_ROW,
    details: [
      'Which review fits which change: docs/choosing-a-review.md',
      '',
      'What to review (one; with none, the branch\'s open PR, else uncommitted work, else its commits):',
      '  <pr>                          a pull request, by number',
      '  --commit <rev>                one commit, against its first parent',
      '  --range <base>..<head>        the commits in <head> that <base> lacks',
      '  --uncommitted [--staged]      your working tree, or only what is staged, before you commit;',
      '    [--intent <line>]           say what it is for, or only Lite runs',
      '  --exclude <glob>…             leave matching files out of the review',
      '',
      'Level (at most one; with none, the change\'s size and risk pick it, never Ultra):',
      '  --lite | --standard | --deep | --ultra',
      '',
      'Purpose (with none, a code review):',
      `  ${`--${TESTING_FLAG}`.padEnd(30)}test the change (QA mode) instead of reviewing its code`,
      '',
      'Reviewing again (with none, a reviewed PR gets only the commits since its last finished review):',
      '  --full                        review the whole PR again',
      '  --join                        continue the run already active for this change',
      '  --replace                     replace the active run, once you know its worker has stopped',
      '  --replace-run <run>           replace that run; for uncommitted work, reuse its snapshot',
      '',
      'Once the report is delivered (with none, a run that needs nothing more from you finishes then):',
      '  --post                        you asked to post it on the PR: closeout lists the post until it is sent',
      '',
      'The agent that runs it (with none, run drive picks: Claude Code when it is on PATH):',
      '  --host claude|codex',
    ],
    options: { ...levelFlags, [TESTING_FLAG]: flag, commit: value, range: value, uncommitted: flag, staged: flag, intent: value, full: flag, 'since-last': flag, join: flag, replace: flag, 'replace-run': value, post: flag, host: value, exclude: values },
    load: () => import('./run-start'),
  },
  cancel: {
    usage: 'run cancel <run>',
    summary: 'cancel a run and keep its work',
    audience: 'user',
    row: END_ROW,
    load: async () => ({ main: (await import('./run-start')).cancel }),
  },
  drive: {
    usage: 'run drive <run> [--host claude|codex] [--confirm] [--take-over] [--json]',
    summary: 'run a review to its report with your own Claude Code or Codex',
    audience: 'user',
    row: RUN_ROW,
    options: { host: value, confirm: flag, 'take-over': flag, json: flag },
    load: async () => ({ main: (await import('./headless')).drive }),
  },
  finish: {
    usage: 'run finish <run>',
    summary: 'finish a delivered review that needs nothing more from you',
    audience: 'user',
    row: END_ROW,
    load: () => import('./run-finish'),
  },
}

export const CHECK_COMMANDS: Record<string, Command> = {
  config: {
    usage: 'check config [--json] [--config <file>] [--notes <file>]',
    summary: "check this repository's .reviewkit/config.json and project.md",
    audience: 'user',
    options: { json: flag, config: value, notes: value },
    load: () => import('./check-config'),
  },
  review: {
    usage: 'check review <run|file>',
    summary: 'validate review.json against the public review schema',
    audience: 'agent',
    load: () => import('./check-review'),
  },
  report: {
    usage: 'check report <run> [--final|--trivial]',
    summary: "validate the run's report.md",
    audience: 'agent',
    options: { final: flag, trivial: flag },
    load: () => import('./check-report'),
  },
  trace: {
    usage: 'check trace <run> [--json]',
    summary: "check a run's session logs against the review's rules: blind plan, subagents, no polling",
    audience: 'agent',
    options: { json: flag },
    load: () => import('./trace-check'),
  },
}

/**
 * Every command, user commands first, in the order `reviewkit help` lists them.
 * COMMAND_REGISTRY below flattens it into one entry per thing to type.
 */
/** `reviewkit help`'s one row for the reviewer's decisions on a finding. */
const DECISION_ROW: HelpRow = { name: 'finding file|dismiss|reopen', summary: 'record that you filed or dismissed a finding, and why, or undo it' }
/** `reviewkit help`'s one row for a finished review's two views. */
/** `reviewkit help`'s one row for sending a review's text to GitHub. */
/** `reviewkit help`'s one row for handing a review to your own agent. */
const GUIDE_ROW: HelpRow = { name: 'guide agent|run', summary: 'hand a review to your agent: the prompt to paste, and what the agent needs' }
const SEND_ROW: HelpRow = { name: 'post|issue', summary: 'show what a PR comment or an issue would say; --confirm <token> sends it' }

export const COMMANDS: Record<string, Command | CommandGroup> = {
  run: {
    usage: 'run <start|drive|cancel|finish> [options]',
    summary: 'start or manage a review run',
    subcommands: RUN_COMMANDS,
  },
  review: {
    usage: 'review <pr> --headless [--host claude|codex] [--lite|--standard|--deep|--ultra] [--full] [--head <sha> | --resume <run>] [--json]',
    summary: 'review a PR without a session (scripts, cron, CI); saves an advisory draft',
    audience: 'user',
    options: { headless: flag, host: value, ...levelFlags, full: flag, head: value, resume: value, json: flag },
    load: () => import('./headless'),
  },
  watch: {
    usage: 'watch [--label <name>] [--author <login>] [--host claude|codex] [--lite|--standard|--deep|--ultra] [--full]',
    summary: 'review new heads of open PRs that match a label or author',
    audience: 'user',
    options: { label: value, author: value, host: value, ...levelFlags, full: flag },
    load: async () => ({ main: (await import('./headless')).watch }),
  },
  status: withForms({
    status: {
      usage: 'status [<pr|run>] [--verbose] [--json | --line] | status [--verbose | --json | --csv runs|stages|findings] [--since <date>] [--pr <n>] [--all-repos]',
      summary: "your reviews, or one PR's runs; --verbose for usage, --json or --csv export",
      audience: 'user',
    },
    'status --record': {
      usage: 'status <pr|run> --record [--json | --line]',
      summary: "save a run's token counts from the host logs that still exist",
      audience: 'agent',
    },
  }, {
    options: { json: flag, verbose: flag, line: flag, record: flag, csv: value, since: value, pr: value, 'all-repos': flag },
    load: async () => ({ main: (await import('./stage')).status }),
  }),
  ui: {
    usage: 'ui [<run|pr>]',
    summary: 'start, follow or read reviews in the terminal; plain reviewkit opens it too',
    audience: 'user',
    load: async () => ({ main: openTui }),
  },
  report: withForms({
    report: {
      usage: 'report <run> [--final|--verification-input [--host claude|codex]]',
      summary: 'render report.md and review.json from the run findings',
      audience: 'agent',
    },
    'report --show': {
      usage: 'report <run> --show',
      summary: 'print a finished review, even after cleanup',
      audience: 'user',
    },
  }, {
    options: { final: flag, show: flag, 'verification-input': flag, host: value },
    load: () => import('./report'),
  }),
  finding: withForms({
    'finding add': { usage: 'finding add <run> --json', summary: 'record a finding', audience: 'agent' },
    'finding update': { usage: 'finding update <run> <finding-id> --json', summary: 'revise a finding', audience: 'agent' },
    'finding remove': { usage: 'finding remove <run> <finding-id>', summary: 'remove a finding', audience: 'agent' },
    'finding file': { usage: 'finding file <run> <finding-id>… [--reason <text>]', summary: 'record that you filed a finding, and where', audience: 'user', row: DECISION_ROW },
    'finding dismiss': { usage: 'finding dismiss <run> <finding-id>… --kind contradicted|decided|not-worth-it [--reason <text>]', summary: 'record that you dismissed a finding, and why', audience: 'user', row: DECISION_ROW },
    'finding reopen': { usage: 'finding reopen <run> <finding-id>…', summary: 'undo your decision on a finding: it is open again', audience: 'user', row: DECISION_ROW },
    'finding status': { usage: 'finding status <run|pr|target> [--json]', summary: "what happened to a run's findings, or to all of a PR's or target's", audience: 'user' },
    'finding resolved': { usage: 'finding resolved <run> [--json]', summary: 'the earlier findings a run no longer raises, as the section its PR comment ends with', audience: 'agent' },
  }, {
    options: { json: flag, reason: value, kind: value },
    load: () => import('./findings'),
  }),
  manual: {
    usage: 'manual <run> [<check-id> --result pass|fail|skip [--note <text>]] [--json]',
    summary: "a run's manual checks, or record one's result (pass, fail or skip) and a note",
    audience: 'user',
    options: { result: value, note: value, json: flag },
    load: () => import('./manual'),
  },
  post: {
    usage: 'post <run> [<finding-id>…] [--confirm <token> | --decline] [--json]',
    summary: 'show the review, or chosen findings, as the PR comment it would post; --confirm <token> posts exactly that, --decline drops a requested post',
    audience: 'user',
    row: SEND_ROW,
    options: { confirm: value, decline: flag, json: flag },
    load: async () => ({ main: (await import('./post')).postMain }),
  },
  issue: {
    usage: 'issue <run> [<draft>] [--confirm <token> | --decline] [--json]',
    summary: "list a run's issue drafts, or show one as the issue it would file; --confirm <token> files exactly that, --decline leaves it unfiled",
    audience: 'user',
    row: SEND_ROW,
    options: { confirm: value, decline: flag, json: flag },
    load: async () => ({ main: (await import('./post')).issueMain }),
  },
  guide: withForms({
    'guide agent': { usage: 'guide agent', summary: 'what an agent needs to discuss and act on a review, for this version', audience: 'user', row: GUIDE_ROW },
    'guide run': { usage: 'guide run <run> [--with-report]', summary: 'the short prompt that hands a run to your agent; --with-report adds the report', audience: 'user', row: GUIDE_ROW },
  }, {
    options: { 'with-report': flag },
    load: async () => ({ main: (await import('./agent-guide')).guideMain }),
  }),
  check: {
    usage: 'check <config|review|report|trace> [options]',
    summary: "validate a repo's .reviewkit/ files, or a run's review.json, report.md or session logs",
    subcommands: CHECK_COMMANDS,
  },
  compare: {
    usage: 'compare <before-run> <after-run> [--rates <file>] [--json] | compare --pairs [--all-repos] [--json]',
    summary: 'compare two reviews, or (--pairs) every head reviewed twice',
    audience: 'user',
    options: { rates: value, json: flag, pairs: flag, 'all-repos': flag },
    load: () => import('./compare'),
  },
  'revert-check': withForms({
    'revert-check': {
      usage: 'revert-check <run> [--rerun]',
      summary: "do the PR's tests fail with its source reverted? Joins the run's running check or reuses its saved result",
      audience: 'agent',
    },
    'revert-check --base': {
      usage: 'revert-check [--base <rev>] [--head <rev>] [--mutation] [--keep] [--database-url <url>]',
      summary: 'do the tests fail with the source between two commits reverted?',
      audience: 'user',
    },
  }, {
    options: { base: value, head: value, mutation: flag, keep: flag, rerun: flag, 'database-url': value },
    load: () => import('./revert-check'),
  }),
  export: {
    usage: 'export <run|review.json> --sarif|--github-check|--inline-review [--out <file>] [--publish]',
    summary: 'export SARIF, a neutral check or a pending inline review',
    audience: 'user',
    options: { sarif: flag, 'github-check': flag, 'inline-review': flag, out: value, publish: flag },
    load: () => import('./adapters'),
  },
  init: {
    usage: 'init [--update] [--host claude|codex]',
    summary: 'set up this repository: start an agent for it, or copy the command for yours',
    audience: 'user',
    options: { update: flag, host: value },
    load: () => import('./init'),
  },
  settings: {
    usage: 'settings [init | set --json]',
    options: { json: flag },
    summary: 'your settings: models and which optional stages run',
    audience: 'user',
    load: () => import('./settings'),
  },
  doctor: {
    usage: 'doctor [--json]',
    summary: 'is this machine and repository ready for a review, and what to fix',
    audience: 'user',
    options: { json: flag },
    load: () => import('./doctor'),
  },
  cleanup: {
    usage: 'cleanup [<pr>… | --all] [--dry-run] | cleanup <pr>… --history [--dry-run] | cleanup --purge [--history] [--dry-run] | cleanup --retention [--dry-run] | cleanup --trim <run> [--keep-review|--keep-audit [--keep-execute]] [--dry-run]',
    summary: 'remove review workspaces; --purge removes all that reviews left here',
    audience: 'user',
    options: { purge: flag, all: flag, history: flag, retention: flag, trim: flag, 'keep-audit': flag, 'keep-execute': flag, 'keep-review': flag, 'dry-run': flag },
    load: () => import('./cleanup'),
  },
  work: {
    usage: 'work <run> --host claude|codex [--stage <stage>]',
    summary: 'claim a ready stage: begin it and return its spec and evidence, or why none can begin',
    audience: 'agent',
    options: { host: value, stage: value },
    load: () => import('./work'),
  },
  submit: {
    usage: 'submit <run> <stage> --attempt <id> [--model <id>] [--inline-reason <why>] (--host claude|codex | --no-claim)',
    summary: "check a claimed stage's output, complete it, and claim the next",
    audience: 'agent',
    options: { attempt: value, model: value, 'inline-reason': value, host: value, 'no-claim': flag },
    load: async () => ({ main: (await import('./work')).submit }),
  },
  next: {
    usage: 'next <run> [--json]',
    summary: 'the stages that can begin now, or "done"',
    audience: 'agent',
    options: { json: flag },
    load: async () => ({ main: (await import('./stage')).next }),
  },
  stage: withForms({
    'stage spec': { usage: 'stage spec <run> <stage> [--json] --host claude|codex', summary: "a stage's spec: what to read and write, and with which model", audience: 'agent' },
    'stage begin': { usage: 'stage begin <run> <stage>', summary: 'begin a stage; refuses steps out of order', audience: 'agent' },
    'stage fail': { usage: 'stage fail <run> <stage> [--attempt <id>]', summary: 'record that a stage failed', audience: 'agent' },
    'stage done': { usage: 'stage done <run> <stage> [--model <id>] [--attempt <id>]', summary: 'complete a stage once its output is written', audience: 'agent' },
    'stage skip': { usage: 'stage skip <run> <stage>… --reason <why>', summary: 'skip stages, saying why', audience: 'agent' },
  }, {
    options: { reason: value, json: flag, host: value, model: value, attempt: value },
    load: () => import('./stage'),
  }),
  evidence: withForms({
    'evidence add': { usage: 'evidence add <run> --json', summary: 'record evidence a stage established', audience: 'agent' },
    'evidence list': { usage: 'evidence list <run> --stage <stage> [--environment <text>] [--json]', summary: 'list the evidence a stage may reuse', audience: 'agent' },
    'evidence resolve': { usage: 'evidence resolve <run> <evidence-id> --stage <stage> --by <evidence-id>', summary: 'resolve unchecked work with later evidence', audience: 'agent' },
  }, {
    options: { json: flag, stage: value, environment: value, by: value },
    load: () => import('./evidence'),
  }),
  budget: {
    usage: 'budget <run> [--json] | budget <run> --continue <tokens> | budget <run> --finish',
    summary: "a run's soft token budget: check it, raise it, or stop optional work",
    audience: 'agent',
    options: { json: flag, continue: value, finish: flag },
    load: () => import('./budget'),
  },
  render: {
    usage: 'render <review.json> [--out <file>]',
    summary: 'render the complete JSON review without a database',
    audience: 'agent',
    options: { out: value },
    load: async () => ({ main: (await import('./delivery')).renderMain }),
  },
  closeout: {
    usage: 'closeout <run|review.json>',
    summary: 'print the fixed verdict, asks and full report location',
    audience: 'agent',
    load: async () => ({ main: (await import('./delivery')).closeoutMain }),
  },
  prepare: {
    usage: 'prepare <run> [--install]',
    summary: 'prepare a pinned manual-testing worktree; optionally install dependencies, without starting the app',
    audience: 'agent',
    options: { install: flag },
    load: () => import('./prepare'),
  },
  'headless-guard': {
    usage: 'headless-guard',
    summary: "headless Claude's PreToolUse hook: refuses a Bash call that could write a file or run a second command",
    audience: 'agent',
    load: () => import('./bash-guard'),
  },
  root: {
    usage: 'root',
    summary: 'print where the tool is installed',
    audience: 'agent',
    load: async () => ({ main: () => console.log(toolRoot()) }),
  },
}

/**
 * `reviewkit ui`, and plain `reviewkit` in a terminal: the TUI (#124). It is
 * bundled apart, as dist/reviewkit-tui.mjs (scripts/build.mjs), and imported
 * only here, so no other command loads Ink, React or Yoga.
 */
async function openTui(args: Args): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('reviewkit ui needs an interactive terminal; `reviewkit status` lists the finished reviews and `reviewkit report <run> --show` prints one')
    process.exit(2)
  }
  // Ink's colours ignore NO_COLOR (https://no-color.org); FORCE_COLOR=0 turns them off, and must be set before Ink loads.
  if (process.env.NO_COLOR) process.env.FORCE_COLOR = '0'
  const { main } = await loadTui()
  await main(args)
}

/** The TUI bundle: the CLI's one way in, a dynamic import (scripts/build.mjs). */
const loadTui = () => import('../tui/index')

/**
 * Whether plain `reviewkit` opens the TUI: in a terminal (stdin and stdout)
 * that isn't `TERM=dumb`, outside CI, inside a git repository. An agent's
 * shell tool may give it a terminal; it would wait on keys no one presses, so
 * those cases print the help, as always. `reviewkit ui` opens it regardless.
 */
function opensTui(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.env.TERM === 'dumb' || process.env.CI) return false
  return gitOk(['rev-parse', '--is-inside-work-tree'], { cwd: process.cwd() })
}

/** One thing to type: a command, a group's subcommand (`run start`) or a form (`finding file`). */
export interface CommandEntry {
  /** What to type after `reviewkit`, without arguments: `status`, `run start`, `finding file`, `status --record`. */
  name: string
  usage: string
  summary: string
  audience: Audience
  /** The help row it shares with its sibling forms, when it shares one. */
  row?: HelpRow
}

function entriesOf(name: string, command: Command): CommandEntry[] {
  if (command.forms) return Object.entries(command.forms).map(([form, { usage, summary, audience, row }]) => ({ name: form, usage, summary, audience, ...(row ? { row } : {}) }))
  return [{ name, usage: command.usage, summary: command.summary, audience: command.audience, ...(command.row ? { row: command.row } : {}) }]
}

/**
 * Every command, one entry per thing to type, each in exactly one audience.
 * `reviewkit help` lists the user entries and `reviewkit help agent` the rest;
 * anything that offers a person actions (the TUI) reads the user entries.
 */
export const COMMAND_REGISTRY: readonly CommandEntry[] = Object.entries(COMMANDS).flatMap(([name, command]) =>
  'subcommands' in command
    ? Object.entries(command.subcommands).flatMap(([sub, entry]) => entriesOf(`${name} ${sub}`, entry))
    : entriesOf(name, command))

import { toolRoot } from './tool-root'
export { toolRoot }

/**
 * `reviewkit help`: the commands a person types, by name, to fit one screen.
 * With `audience: 'agent'`, the plumbing, with the arguments an agent needs;
 * with `all`, both.
 */
export function helpText({ audience = 'user', all = false }: { audience?: Audience; all?: boolean } = {}): string {
  const of = (wanted: Audience) => COMMAND_REGISTRY.filter((entry) => entry.audience === wanted)
  // A shared row (`finding file|dismiss|reopen`) doesn't widen the column: its summary follows it after two spaces.
  const list = (rows: [name: string, summary: string, shared: boolean][]) => {
    const width = Math.max(...rows.filter(([, , shared]) => !shared).map(([name]) => name.length)) + 2
    return rows.map(([name, summary]) => `  ${name.length + 2 > width ? `${name}  ` : name.padEnd(width)}${summary}`)
  }
  // Forms that share a row are listed once, at the first of them.
  const user = list(of('user').flatMap((entry, i, all): [string, string, boolean][] =>
    !entry.row ? [[entry.name, entry.summary, false]]
      : all.findIndex((one) => one.row?.name === entry.row!.name) === i ? [[entry.row.name, entry.row.summary, true]] : []))
  // An agent needs the arguments too, so each takes two lines.
  const agent = of('agent').flatMap((entry) => [`  ${entry.usage.split(' [')[0].split(' |')[0]}`, `      ${entry.summary}`])
  const plumbing = ['The review skills, hooks and integrations run these for you; a person rarely needs them:', '', ...agent]
  return [
    'usage: reviewkit <command> [args]',
    ...(audience === 'agent' && !all ? ['', ...plumbing] : [
      // One line, right above the list, so every command a person types still fits one 24-line screen.
      'Review a PR: reviewkit review <N> --headless. Which fits: docs/choosing-a-review.md',
      ...user,
      ...(all ? ['', ...plumbing] : []),
    ]),
    '',
    audience === 'agent' || all
      ? 'reviewkit help <command> shows its options; reviewkit help lists only the commands a person types.'
      : 'reviewkit help <command> shows its options; reviewkit help agent lists what the review skills run.',
  ].join('\n')
}

/** Parse a command's arguments against its options. Throws on an unknown or malformed flag. */
export function parseCommand(command: Command, argv: string[]): Args {
  const { values, positionals } = parseArgs({ args: argv, options: command.options ?? {}, allowPositionals: true, strict: true })
  return { values: values as Args['values'], positionals }
}

const HELP_FLAGS = new Set(['--help', '-h'])

/**
 * Whether `--help` or `-h` stands as a flag of its own in a command's arguments,
 * not as the value of a string option (`--intent -h`) or after `--`.
 */
function wantsHelp(command: Command, argv: string[]): boolean {
  const options = command.options ?? {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') return false
    if (HELP_FLAGS.has(arg)) return true
    const option = arg.startsWith('--') && !arg.includes('=') ? options[arg.slice(2)] : undefined
    if (option?.type === 'string') i++
  }
  return false
}

function commandHelp(command: Command | CommandGroup | Form): string {
  if ('subcommands' in command) {
    return Object.values(command.subcommands).map((entry) => `usage: reviewkit ${entry.usage}`).join('\n')
  }
  if ('forms' in command && command.forms) return Object.values(command.forms).map(commandHelp).join('\n')
  const details = 'details' in command && command.details ? ['', ...command.details] : []
  return [`usage: reviewkit ${command.usage}`, `  ${command.summary}`, ...details].join('\n')
}

/**
 * `reviewkit internal <verb> <json>`: what the CLI runs in its own child
 * processes (self.ts), with JSON the parent wrote. Not for people or agents,
 * so it is outside COMMANDS, and no help or COMMAND_REGISTRY lists it.
 */
const INTERNAL: Record<string, (json: string) => void | Promise<void>> = {
  /** The start wizard's preview (start-preview.ts), from the TUI bundle, which exports it. */
  'preview-start': async (json) => (await loadTui()).previewChild(json),
  /** One mutation check test run, under its deadline (mutation-check.ts). */
  'timed-run': async (json) => (await import('./mutation-check')).timedRun(json),
}

async function run(argv: string[]): Promise<void> {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`reviewkit needs Node 22.13 or newer, for node:sqlite (found ${process.version})`)
    process.exit(2)
  }
  const [name, ...rest] = argv
  if (name === 'internal') {
    const [verb, json, ...extra] = rest
    if (verb === undefined || !Object.hasOwn(INTERNAL, verb) || json === undefined || extra.length) {
      console.error(`reviewkit internal: ReviewKit runs this itself; usage: reviewkit internal ${Object.keys(INTERNAL).join('|')} <json>`)
      process.exit(2)
    }
    return INTERNAL[verb](json)
  }
  if (name === undefined && opensTui()) return run(['ui'])
  if (name === undefined || name === 'help' || name === '-h' || name === '--help') {
    const all = rest.includes('--all')
    const [topic, sub] = rest.filter((arg) => arg !== '--all')
    if (topic === 'agent' && sub === undefined) {
      console.log(helpText({ audience: 'agent', all }))
      return
    }
    // `help agent <command>` is `help <command>`.
    if (topic === 'agent') return run(['help', ...rest.slice(rest.indexOf('agent') + 1)])
    const group = topic !== undefined && Object.hasOwn(COMMANDS, topic) ? COMMANDS[topic] : undefined
    const forms = group && 'forms' in group ? group.forms : undefined
    const about = sub === undefined ? group
      : group && 'subcommands' in group ? (Object.hasOwn(group.subcommands, sub) ? group.subcommands[sub] : group)
        : forms && Object.hasOwn(forms, `${topic} ${sub}`) ? forms[`${topic} ${sub}`] : group
    if (topic !== undefined && !about) {
      console.error(`reviewkit: unknown command '${topic}' (reviewkit help)`)
      process.exit(2)
    }
    console.log(about ? commandHelp(about) : helpText({ all }))
    return
  }
  if (!Object.hasOwn(COMMANDS, name)) {
    console.error(`reviewkit: unknown command '${name}' (reviewkit help)`)
    process.exit(2)
  }
  const group = COMMANDS[name]
  const sub = 'subcommands' in group ? rest.shift() : undefined
  if (sub !== undefined && HELP_FLAGS.has(sub)) {
    console.log(commandHelp(group))
    return
  }
  const command = 'subcommands' in group ? (sub && Object.hasOwn(group.subcommands, sub) ? group.subcommands[sub] : undefined) : group
  if (!command) {
    console.error(commandHelp(group))
    process.exit(2)
  }
  if (wantsHelp(command, rest)) {
    console.log(commandHelp(command))
    return
  }
  let args: Args
  try {
    args = parseCommand(command, rest)
  } catch (error) {
    // Node appends advice about `--` to every unknown-option message; keep the first sentence.
    const message = (error as Error).message.replace(/\. To specify a positional argument[\s\S]*$/, '')
    console.error(`reviewkit ${sub ? `${name} ${sub}` : name}: ${message}\nusage: reviewkit ${command.usage}`)
    process.exit(2)
  }
  const { main } = await command.load()
  await main(args)
}

/** `reviewkit <argv>`, from entry.ts. A failure prints its message, and exits 1. */
export async function runCli(argv: string[]): Promise<void> {
  try {
    await run(argv)
  } catch (error) {
    // The message says what went wrong and what to do; the stack only helps when debugging ReviewKit itself.
    const debug = Boolean(process.env.REVIEWKIT_DEBUG)
    console.error(error instanceof Error ? (debug ? (error.stack ?? error.message) : error.message.startsWith('reviewkit') ? error.message : `reviewkit: ${error.message}`) : error)
    process.exit(1)
  }
}

