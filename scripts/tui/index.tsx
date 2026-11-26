/**
 * `reviewkit ui`: the TUI's entry point (#124). `pnpm build` bundles it into
 * dist/reviewkit-tui.mjs, apart from the CLI, and cli.ts imports it only when
 * the TUI opens, so plain commands never load Ink, React or Yoga. cli.ts
 * checks for a terminal and handles NO_COLOR before importing this file.
 */
import { render } from 'ink'
import { usageError, type Args } from '../review/args'
import { App } from './app'
import { initialRun, openSource, safeSource, type OpenedRun } from './source'

export async function main({ positionals }: Args): Promise<void> {
  if (positionals.length > 1) usageError('usage: reviewkit ui [<run|pr>]')
  const source = openSource()
  try {
    const id = initialRun(source.recent(), positionals[0], source.active())
    // Open it before taking over the screen, so a bad run is a plain error:
    // a finished run opens in the report browser, any other in run progress.
    let initial: OpenedRun | undefined
    let watch: string | undefined
    if (id !== undefined) {
      const { run } = safeSource(source).progress(id)
      if (run.state === 'finished') initial = source.open(id)
      else watch = id
    }
    const app = render(<App source={source} initial={initial} watch={watch} />, {
      // A full-screen app: the reader's scrollback is untouched, and on the
      // alternate screen incremental rendering redraws only what changed.
      alternateScreen: true,
      incrementalRendering: true,
      maxFps: 30,
      exitOnCtrlC: true,
      // cli.ts has checked for a terminal. Ink would otherwise draw nothing until exit when CI is set.
      interactive: true,
    })
    await app.waitUntilExit()
  } finally {
    source.close()
  }
}
