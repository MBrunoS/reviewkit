// The review CLI's single entry point, bundled into dist/reviewkit.mjs by
// `pnpm build`. bin/reviewkit only finds the clone and runs this.
//
// Every command is a row in COMMANDS: its usage line, its options, and a lazy
// import of the module whose main() runs it. Each command loads only when it
// runs, and its flags are checked here, the same way for all of them.
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import type { Args } from './args'
import { TESTING_FLAG } from './testing'

/**
 * Who a command is for. `user` commands are the ones `reviewkit help` lists;
 * `agent` commands are the review skills' lifecycle API, listed by
 * `reviewkit help --all`; `hidden` ones are listed nowhere.
 */
type Audience = 'user' | 'agent' | 'hidden'

interface Command {
  usage: string
  summary: string
  audience?: Audience
  options?: NonNullable<ParseArgsConfig['options']>
  load: () => Promise<{ main: (args: Args) => void | Promise<void> }>
}

interface CommandGroup {
  usage: string
  summary: string
  audience?: Audience
  subcommands: Record<string, Command>
}

const flag = { type: 'boolean' } as const
const value = { type: 'string' } as const
const values = { type: 'string', multiple: true } as const
/** Level overrides. `--quick` stays one release as a deprecated alias for `--lite`. */
const levelFlags = { lite: flag, standard: flag, deep: flag, ultra: flag, quick: flag } as const

export const RUN_COMMANDS: Record<string, Command> = {
  start: {
    usage: `run start [<pr> | --commit <rev> | --range <base>..<head> | --uncommitted [--staged] [--intent <line>]] [--lite|--standard|--deep|--ultra] [--${TESTING_FLAG}] [--full] [--join|--replace|--replace-run <run>] [--host claude|codex] [--session <uuid>] [--exclude <glob>]…`,
    summary: 'prepare a review workspace and estimate input',
    options: { ...levelFlags, [TESTING_FLAG]: flag, commit: value, range: value, uncommitted: flag, staged: flag, intent: value, full: flag, 'since-last': flag, join: flag, replace: flag, 'replace-run': value, host: value, exclude: values, session: value },
    load: () => import('./run-start'),
  },
  cancel: {
    usage: 'run cancel <run>',
    summary: 'cancel a specific run and retain its work',
    load: async () => ({ main: (await import('./run-start')).cancel }),
  },
  wait: {
    usage: 'run wait <run> [--session <uuid>] --reason confirmation|reviewer',
    summary: 'record a wait for confirmation or reviewer input',
    options: { session: value, reason: value },
    load: async () => ({ main: (await import('./run-start')).wait }),
  },
  resume: {
    usage: 'run resume <run> [--session <uuid>] [--recover <previous-session|unowned>]',
    summary: 'resume a waiting run or recover ownership',
    options: { session: value, recover: value },
    load: async () => ({ main: (await import('./run-start')).resume }),
  },
}

export const CHECK_COMMANDS: Record<string, Command> = {
  config: {
    usage: 'check config [--json] [--config <file>] [--notes <file>]',
    summary: 'validate .reviewkit/config.json and project.md against this repo',
    options: { json: flag, config: value, notes: value },
    load: () => import('./check-config'),
  },
  review: {
    usage: 'check review <run|file>',
    summary: 'validate review.json against the public review schema',
    load: () => import('./check-review'),
  },
  report: {
    usage: 'check report <run> [--final|--trivial]',
    summary: "validate the run's report.md",
    options: { final: flag, trivial: flag },
    load: () => import('./check-report'),
  },
  trace: {
    usage: 'check trace <run> [--json]',
    summary: "check a run's session logs against the review's rules: blind plan, subagents, no polling",
    options: { json: flag },
    load: () => import('./trace-check'),
  },
}

export const COMMANDS: Record<string, Command | CommandGroup> = {
  export: {
    usage: 'export <run|review.json> --sarif|--github-check|--inline-review [--out <file>] [--publish]',
    summary: 'export advisory SARIF, a neutral check or a pending inline review',
    options: { sarif: flag, 'github-check': flag, 'inline-review': flag, out: value, publish: flag },
    load: () => import('./adapters'),
  },
  render: {
    usage: 'render <review.json> [--out <file>]',
    summary: 'render the complete JSON review without a database',
    options: { out: value },
    load: async () => ({ main: (await import('./delivery')).renderMain }),
  },
  closeout: {
    usage: 'closeout <run|review.json>',
    summary: 'print the fixed verdict, asks and full report location',
    load: async () => ({ main: (await import('./delivery')).closeoutMain }),
  },
  prepare: {
    usage: 'prepare <run> [--install]',
    summary: 'prepare a pinned manual-testing worktree; optionally install dependencies, without starting the app',
    options: { install: flag },
    load: () => import('./prepare'),
  },
  run: {
    usage: 'run <start|cancel|wait|resume> [options]',
    summary: 'start or manage a review run',
    audience: 'agent',
    subcommands: RUN_COMMANDS,
  },
  review: {
    usage: 'review <pr> --headless [--host claude|codex] [--lite|--standard|--deep|--ultra] [--full] [--head <sha> | --resume <run>] [--json]',
    summary: 'review a PR without an interactive session (scripts, cron, CI) and save an advisory draft',
    options: { headless: flag, host: value, ...levelFlags, full: flag, head: value, resume: value, json: flag },
    load: () => import('./headless'),
  },
  watch: {
    usage: 'watch [--label <name>] [--author <login>] [--host claude|codex] [--lite|--standard|--deep|--ultra] [--full]',
    summary: 'review unseen heads of open pull requests matching a label or author',
    options: { label: value, author: value, host: value, ...levelFlags, full: flag },
    load: async () => ({ main: (await import('./headless')).watch }),
  },
  work: {
    usage: 'work <run> --host claude|codex [--stage <stage> [--adopt]] [--session <uuid>]',
    summary: 'claim a ready stage: begin it and return its spec and evidence, or why none can begin',
    audience: 'agent',
    options: { host: value, stage: value, adopt: flag, session: value },
    load: () => import('./work'),
  },
  submit: {
    usage: 'submit <run> <stage> --attempt <id> [--model <id>] [--inline-reason <why>] (--host claude|codex | --no-claim) [--session <uuid>]',
    summary: "check a claimed stage's output, complete it, and claim the next",
    audience: 'agent',
    options: { attempt: value, model: value, 'inline-reason': value, host: value, 'no-claim': flag, session: value },
    load: async () => ({ main: (await import('./work')).submit }),
  },
  next: {
    usage: 'next <run> [--json]',
    summary: 'the stages that can begin now, or "done"',
    audience: 'agent',
    options: { json: flag },
    load: async () => ({ main: (await import('./stage')).next }),
  },
  stage: {
    usage: 'stage spec <run> <stage> [--json] --host claude|codex | stage begin <run> <stage> | stage fail <run> <stage> [--attempt <id>] | stage done <run> <stage> [--model <id>] [--attempt <id>] | stage skip <run> <stage>… --reason <why>',
    summary: 'move a run through its stages; refuses steps out of order',
    audience: 'agent',
    options: { reason: value, json: flag, host: value, model: value, session: value, attempt: value },
    load: () => import('./stage'),
  },
  status: {
    usage: 'status [<pr|run>] [--verbose] [--json | --line] [--record] | status [--verbose | --json | --csv runs|stages|findings | --html [--out <file>] | --open] [--since <date>] [--pr <n>] [--all-repos]',
    summary: "your reviews, or one PR's runs; --verbose adds tokens, timing and outcomes, --open an analytics page",
    options: { json: flag, verbose: flag, line: flag, record: flag, csv: value, html: flag, open: flag, out: value, since: value, pr: value, 'all-repos': flag },
    load: async () => ({ main: (await import('./stage')).status }),
  },
  finding: {
    usage: 'finding add <run> --json | finding update <run> <finding-id> --json | finding remove <run> <finding-id> | finding file <run> <finding-id>… [--reason <text>] | finding dismiss <run> <finding-id>… --kind contradicted|decided|not-worth-it [--reason <text>] | finding status <run> [--json]',
    summary: 'record, revise or remove a finding; record it filed or dismissed, and why; show its status',
    audience: 'agent',
    options: { json: flag, reason: value, kind: value },
    load: () => import('./findings'),
  },
  evidence: {
    usage: 'evidence add <run> --json | evidence list <run> --stage <stage> [--environment <text>] [--json] | evidence resolve <run> <evidence-id> --stage <stage> --by <evidence-id>',
    summary: 'record evidence a stage established, list what a stage may reuse, or resolve unchecked work',
    audience: 'agent',
    options: { json: flag, stage: value, environment: value, by: value },
    load: () => import('./evidence'),
  },
  budget: {
    usage: 'budget <run> [--json] | budget <run> --continue <tokens> | budget <run> --finish',
    summary: "a run's soft token budget: check it, raise it, or stop optional work",
    audience: 'agent',
    options: { json: flag, continue: value, finish: flag },
    load: () => import('./budget'),
  },
  'revert-check': {
    usage: 'revert-check <run> [--rerun] | [--base <rev>] [--head <rev>] [--mutation] [--keep] [--database-url <url>]',
    summary: "do the PR's tests fail with its source reverted? With a run, joins its running check or reuses its saved result",
    audience: 'agent',
    options: { base: value, head: value, mutation: flag, keep: flag, rerun: flag, 'database-url': value },
    load: () => import('./revert-check'),
  },
  report: {
    usage: 'report <run> [--show|--final|--verification-input [--host claude|codex]]',
    summary: 'render report.md and review.json from the run findings',
    audience: 'agent',
    options: { final: flag, show: flag, 'verification-input': flag, host: value },
    load: () => import('./report'),
  },
  check: {
    usage: 'check <config|review|report|trace> [options]',
    summary: "validate a repo's .reviewkit/ files, or a run's review.json, report.md or session logs",
    subcommands: CHECK_COMMANDS,
  },
  cleanup: {
    usage: 'cleanup [<pr>… | --all] [--dry-run] | cleanup <pr>… --history [--dry-run] | cleanup --purge [--history] [--dry-run] | cleanup --retention [--dry-run] | cleanup --trim <run> [--keep-review|--keep-audit [--keep-execute]] [--dry-run]',
    summary: "remove review workspaces; --purge removes everything reviews left in this repo",
    options: { purge: flag, all: flag, history: flag, retention: flag, trim: flag, 'keep-audit': flag, 'keep-execute': flag, 'keep-review': flag, 'dry-run': flag },
    load: () => import('./cleanup'),
  },
  settings: {
    usage: 'settings [init | set --json]',
    options: { json: flag },
    summary: 'your settings: models and which optional stages run; init creates them',
    load: () => import('./settings'),
  },
  doctor: {
    usage: 'doctor [--json]',
    summary: 'check that this machine and repository are ready for a review, and say what to fix',
    options: { json: flag },
    load: () => import('./doctor'),
  },
  compare: {
    usage: 'compare <before-run> <after-run> [--rates <file>] [--json]',
    summary: 'compare usage, timing, settings and findings of two completed reviews',
    options: { rates: value, json: flag },
    load: () => import('./compare'),
  },
  'headless-guard': {
    usage: 'headless-guard',
    summary: "headless Claude's PreToolUse hook: refuses a Bash call that could write a file or run a second command",
    audience: 'hidden',
    load: () => import('./bash-guard'),
  },
  root: {
    usage: 'root',
    summary: 'print where the tool is installed',
    audience: 'hidden',
    load: async () => ({ main: () => console.log(toolRoot()) }),
  },
}

/** The clone: the folder above this file (dist/ or scripts/review/) that holds skills/. */
export function toolRoot(from = dirname(fileURLToPath(import.meta.url))): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'skills'))) return dir
    if (dirname(dir) === dir) return from
  }
}

/** The commands you run yourself; with `all`, also the ones the review skills run for you. */
export function helpText({ all = false } = {}): string {
  const rows = (audience: Audience) => Object.values(COMMANDS)
    .filter((c) => (c.audience ?? 'user') === audience)
    .map((c) => [c.usage.split(' [')[0].split(' |')[0], c.summary])
  const user = rows('user')
  const agent = all ? rows('agent') : []
  const width = Math.max(...[...user, ...agent].map(([u]) => u.length)) + 2
  const list = (r: string[][]) => r.map(([u, s]) => `  ${u.padEnd(width)}${s}`)
  return [
    'usage: reviewkit <command> [args]',
    '',
    'To review a PR, run /review <N> in Claude Code or $review <N> in Codex, inside the repository.',
    'These commands are for everything around a review:',
    '',
    ...list(user),
    ...(all ? ['', 'Run by the review skills for you:', '', ...list(agent)] : []),
    '',
    `reviewkit help <command> shows its options${all ? '' : '; reviewkit help --all also lists the commands the review skills run'}`,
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

function commandHelp(command: Command | CommandGroup): string {
  if ('subcommands' in command) {
    return Object.values(command.subcommands).map((entry) => `usage: reviewkit ${entry.usage}`).join('\n')
  }
  return `usage: reviewkit ${command.usage}\n  ${command.summary}`
}

async function run(argv: string[]): Promise<void> {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error(`reviewkit needs Node 22.13 or newer, for node:sqlite (found ${process.version})`)
    process.exit(2)
  }
  const [name, ...rest] = argv
  if (name === undefined || name === 'help' || name === '-h' || name === '--help') {
    const all = rest.includes('--all')
    const [topic, sub] = rest.filter((arg) => arg !== '--all')
    const group = topic !== undefined && Object.hasOwn(COMMANDS, topic) ? COMMANDS[topic] : undefined
    const about = group && 'subcommands' in group && sub !== undefined && Object.hasOwn(group.subcommands, sub) ? group.subcommands[sub] : group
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

// Only when run as the CLI, so tests can import the table.
if (process.argv[1] && /(?:reviewkit\.mjs|cli\.ts)$/.test(process.argv[1])) {
  run(process.argv.slice(2)).catch((error: unknown) => {
    // The message says what went wrong and what to do; the stack only helps when debugging ReviewKit itself.
    const debug = Boolean(process.env.REVIEWKIT_DEBUG)
    console.error(error instanceof Error ? (debug ? (error.stack ?? error.message) : error.message.startsWith('reviewkit') ? error.message : `reviewkit: ${error.message}`) : error)
    process.exit(1)
  })
}

