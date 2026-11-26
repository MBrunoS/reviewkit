/**
 * `reviewkit ui`: the TUI's entry point (#124). `pnpm build` bundles it into
 * dist/reviewkit-tui.mjs, apart from the CLI, and cli.ts imports it only when
 * the TUI opens, so plain commands never load Ink, React or Yoga. cli.ts
 * checks for a terminal and handles NO_COLOR before importing this file.
 *
 * The start wizard's preview runs this bundle again in a child process, as
 * `previewChild` (start-preview.ts), so it is exported here.
 */
import { render } from 'ink'
import { usageError, type Args } from '../review/args'
import { App } from './app'
import { initialRun, openSource, safeSource, type OpenedRun } from './source'
import { keptGroups } from './process-group'
import { openStarter, RUN_START_WAITING } from './start-preview'
import { openSetup } from './setup'

export { previewChild } from './start-preview'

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
    // With no review at all here yet, it opens on starting one.
    const none = id === undefined && !source.active().length
    const app = render(<App source={source} starter={openStarter(source.root)} setup={openSetup(source.root)} initial={initial} watch={watch} start={none} />, {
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
    // ctrl-c closed the wizard while run start writes the run: this process waits for it (process-group.ts).
    if (keptGroups()) console.error(RUN_START_WAITING)
  } finally {
    source.close()
  }
}
