/**
 * `reviewkit ui`: the TUI's entry point (#124). `pnpm build` bundles it into
 * dist/reviewkit-tui.mjs, apart from the CLI, and cli.ts imports it only when
 * the TUI opens, so plain commands never load Ink, React or Yoga. cli.ts
 * checks for a terminal and handles NO_COLOR before importing this file.
 *
 * The start wizard's preview runs `previewChild` (start-preview.ts) in a child
 * process, through the CLI's hidden `internal preview-start`, which reaches it
 * by the same import as the TUI, so it is exported here.
 */
import { basename } from 'node:path'
import { render } from 'ink'
import { usageError, type Args } from '../review/args'
import { git } from '../review/proc'
import { App } from './app'
import { NextApp } from './next/app'
import { fileQueue } from './next/queue'
import { InputFilter, MouseHub, MOUSE_OFF, MOUSE_ON } from './next/mouse'
import { parseRunId } from '../review/runs'
import { initialRun, openSource, safeSource } from './source'
import { keptCommands, keptGroups, waitingMessage } from '../review/process-group'
import { openStarter } from './start-preview'
import { openSetup } from './setup'
import { MODE, PLAIN, screenColors } from './theme'
import { checkForUpdate, updateNotice } from '../review/update'

/** Home's line about a newer release: the day-old answer, or one `git ls-remote` (update.ts). */
const releaseLine = () => checkForUpdate().then(({ info }) => (info ? updateNotice(info).replace(/`/g, '') : undefined))

export { previewChild } from './start-preview'

/** "my-app · main": the checkout's folder and its branch, for the header. Nothing when git can't say. */
export function repoName(root: string): string {
  const name = basename(root)
  let head = ''
  try {
    head = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, stderr: 'ignore', timeout: 2000 })
  } catch { /* no commits yet, or git is slow: the folder alone */ }
  return head && head !== 'HEAD' ? `${name} · ${head}` : name
}

export async function main({ positionals }: Args): Promise<void> {
  if (positionals.length > 1) usageError('usage: reviewkit ui [<run|pr>]')
  const source = openSource()
  try {
    // With nothing named it opens on Home; a PR or target opens its review, and a run its target's review with that run selected.
    const named = positionals[0]
    const id = named === undefined ? undefined : initialRun(source.recent(), named, source.active())
    // Read it before taking over the screen, so a bad run or target is a plain error.
    let initial: { pr: number; run?: string } | undefined
    if (id !== undefined) {
      const safe = safeSource(source)
      const { run } = safe.progress(id)
      safe.openTarget(run.pr)
      initial = { pr: run.pr, ...(named !== undefined && parseRunId(named) ? { run: id } : {}) }
    }
    // Truecolor: the terminal's own background and text colour become the theme's while the TUI runs, and go back on exit, however it exits.
    const recolor = MODE === 'truecolor' && !PLAIN && process.stdout.isTTY
    const restore = () => { process.stdout.write(screenColors.reset) }
    if (recolor) {
      process.stdout.write(screenColors.set)
      process.once('exit', restore)
    }
    // The walkthrough TUI (next/) is the default. REVIEWKIT_TUI=classic starts the previous one, which still has Home's update notice, history, settings and usage.
    const next = process.env.REVIEWKIT_TUI !== 'classic'
    // The mouse (next/mouse.tsx): the terminal reports clicks and the wheel, and a filter between it and Ink reads them. REVIEWKIT_MOUSE=0 leaves the mouse to the terminal.
    let mouse: MouseHub | undefined
    let filter: InputFilter | undefined
    let mouseOff = () => {}
    if (next && process.stdin.isTTY && process.stdout.isTTY && process.env.REVIEWKIT_MOUSE !== '0') {
      const out = (sequence: string) => { process.stdout.write(sequence) }
      filter = new InputFilter(process.stdin, (event) => mouse?.handle(event))
      mouse = new MouseHub((input) => { filter?.write(input) }, out)
      out(MOUSE_ON)
      mouseOff = () => { out(MOUSE_OFF); filter?.close(); process.off('exit', mouseOff) }
      process.once('exit', mouseOff)
      // A default death by signal runs no exit handler: give the terminal its mouse back, then die as the signal says.
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => { mouseOff(); process.kill(process.pid, signal) })
    }
    const app = render(next
      ? <NextApp source={source} queue={fileQueue(source.root)} starter={openStarter(source.root)} setup={openSetup(source.root)} {...(mouse ? { mouse } : {})} {...(initial ? { initial: initial.pr } : {})} repo={repoName(source.root)} release={releaseLine} />
      : <App source={source} starter={openStarter(source.root)} setup={openSetup(source.root)} initial={initial} home={named === undefined} repo={repoName(source.root)} release={releaseLine} />, {
      // A full-screen app: the reader's scrollback is untouched, and on the
      // alternate screen incremental rendering redraws only what changed.
      alternateScreen: true,
      incrementalRendering: true,
      maxFps: 30,
      exitOnCtrlC: true,
      // cli.ts has checked for a terminal. Ink would otherwise draw nothing until exit when CI is set.
      interactive: true,
      ...(filter ? { stdin: filter } : {}),
    })
    await app.waitUntilExit().finally(() => {
      mouseOff()
      if (recolor) { restore(); process.off('exit', restore) }
    })
    // Closed while run start writes the run, or run cancel or finish changes it: this process waits for it (process-group.ts), and says which.
    if (keptGroups()) console.error(waitingMessage(keptCommands()))
  } finally {
    source.close()
  }
}
