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

interface Command {
  usage: string
  summary: string
  options?: NonNullable<ParseArgsConfig['options']>
  load: () => Promise<{ main: (args: Args) => void }>
}

const flag = { type: 'boolean' } as const
const value = { type: 'string' } as const

export const COMMANDS: Record<string, Command> = {
  context: {
    usage: 'context <pr> [--quick|--deep] [--since-last]',
    summary: 'build .review/pr-<pr>/ and estimate input',
    options: { quick: flag, deep: flag, 'since-last': flag },
    load: () => import('./context'),
  },
  'revert-check': {
    usage: 'revert-check <pr> | --base <rev> --head <rev> [--keep] [--database-url <url>]',
    summary: "do the PR's tests fail with its source reverted?",
    options: { base: value, head: value, keep: flag, 'database-url': value },
    load: () => import('./revert-check'),
  },
  'check-report': {
    usage: 'check-report <pr> [--final|--trivial|--head]',
    summary: 'validate .review/pr-<pr>/report.md',
    options: { final: flag, trivial: flag, head: flag },
    load: () => import('./check-report'),
  },
  cleanup: {
    usage: 'cleanup [<pr>…] [--trim [--keep-review|--keep-audit [--keep-execute]]] [--all] [--dry-run]',
    summary: 'remove review workspaces',
    options: { all: flag, trim: flag, 'keep-audit': flag, 'keep-execute': flag, 'keep-review': flag, 'dry-run': flag },
    load: () => import('./cleanup'),
  },
  purge: {
    usage: 'purge [--dry-run]',
    summary: 'remove everything the tool ever created',
    options: { 'dry-run': flag },
    load: () => import('./purge'),
  },
  settings: {
    usage: 'settings',
    summary: 'which optional stages run here (your settings)',
    load: () => import('./settings'),
  },
  'check-config': {
    usage: 'check-config [--json] [--config <file>] [--notes <file>]',
    summary: 'validate .reviewkit/config.json against this repo',
    options: { json: flag, config: value, notes: value },
    load: () => import('./check-config'),
  },
  usage: {
    usage: 'usage <pr> [--line|--json] [--record]',
    summary: 'tokens a review used, per stage and model',
    options: { line: flag, json: flag, record: flag },
    load: () => import('./usage'),
  },
  stage: {
    usage: 'stage <pr> <stage>',
    summary: 'mark a stage start for usage',
    load: () => import('./stage'),
  },
  root: {
    usage: 'root',
    summary: 'print where the tool is installed',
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

export function helpText(): string {
  const rows = Object.values(COMMANDS).map((c) => [c.usage.split(' [')[0].split(' |')[0], c.summary])
  const width = Math.max(...rows.map(([u]) => u.length)) + 2
  return ['usage: reviewkit <command> [args]', ...rows.map(([u, s]) => `  ${u.padEnd(width)}${s}`), '', 'reviewkit help <command> shows its options'].join('\n')
}

/** Parse a command's arguments against its options. Throws on an unknown or malformed flag. */
export function parseCommand(command: Command, argv: string[]): Args {
  const { values, positionals } = parseArgs({ args: argv, options: command.options ?? {}, allowPositionals: true, strict: true })
  return { values: values as Args['values'], positionals }
}

async function run(argv: string[]): Promise<void> {
  const [name, ...rest] = argv
  if (name === undefined || name === 'help' || name === '-h' || name === '--help') {
    const about = rest[0] !== undefined && Object.hasOwn(COMMANDS, rest[0]) ? COMMANDS[rest[0]] : undefined
    console.log(about ? `usage: reviewkit ${about.usage}\n  ${about.summary}` : helpText())
    return
  }
  if (!Object.hasOwn(COMMANDS, name)) {
    console.error(`reviewkit: unknown command '${name}' (reviewkit help)`)
    process.exit(2)
  }
  const command = COMMANDS[name]
  let args: Args
  try {
    args = parseCommand(command, rest)
  } catch (error) {
    // Node appends advice about `--` to every unknown-option message; keep the first sentence.
    const message = (error as Error).message.replace(/\. To specify a positional argument[\s\S]*$/, '')
    console.error(`reviewkit ${name}: ${message}\nusage: reviewkit ${command.usage}`)
    process.exit(2)
  }
  const { main } = await command.load()
  main(args)
}

// Only when run as the CLI, so tests can import the table.
if (process.argv[1] && /(?:reviewkit\.mjs|cli\.ts)$/.test(process.argv[1])) {
  run(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error)
    process.exit(1)
  })
}
