// The review CLI's single entry point, bundled into dist/reviewkit.mjs by
// `pnpm build`. bin/reviewkit handles help, `root` and `stage` itself, and
// passes every other command here as the first argument.
//
// Each command loads only when it runs: esbuild wraps a dynamically imported
// module so its top-level code waits for the import. context, purge and
// revert-check run as top-level scripts; the others export main().

export {}

type Command = () => Promise<{ main?: () => void }>

const COMMANDS: Record<string, Command> = {
  context: () => import('./context'),
  'revert-check': () => import('./revert-check'),
  'check-report': () => import('./check-report'),
  cleanup: () => import('./cleanup'),
  purge: () => import('./purge'),
  settings: () => import('./settings'),
  'check-config': () => import('./check-config'),
  usage: () => import('./usage'),
}

const name = process.argv[2]
const load = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
if (!load) {
  console.error(`reviewkit: unknown command '${name ?? ''}' (reviewkit help)`)
  process.exit(2)
}

// Commands read their own arguments from process.argv.slice(2).
process.argv.splice(2, 1)
load()
  .then((command) => command.main?.())
  .catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error)
    process.exit(1)
  })
