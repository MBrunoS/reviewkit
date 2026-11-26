// Stands in for the TUI in start-preview.test.ts: runs the wizard's run start (runCli) with
// the arguments given as JSON, and prints its outcome. With `exit` it exits on its own after
// `ms` while run start is still running, as a TUI that closes normally would.
import { runCli } from '../../../scripts/tui/start-preview'

const [root, cli, argv, mode, ms] = process.argv.slice(2)
runCli(root, JSON.parse(argv) as string[], undefined, cli).then((outcome) => { process.stdout.write(JSON.stringify(outcome)) })
if (mode === 'exit') setTimeout(() => process.exit(0), Number(ms))
