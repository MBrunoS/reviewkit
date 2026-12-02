// The CLI's entry point: `pnpm build` bundles it into dist/reviewkit.mjs, which
// bin/reviewkit runs; `pnpm exec tsx scripts/review/entry.ts <command>` runs the
// sources. Everything else is in cli.ts, which tests import without running it.
import { runCli } from './cli'

await runCli(process.argv.slice(2))
