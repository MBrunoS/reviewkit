/**
 * Copy text to the reader's clipboard: `c` copies the selected thing on any
 * screen with something to copy, and `C` everything on the tab.
 *
 * It writes the OSC 52 sequence, which sets the clipboard through the
 * terminal itself (over SSH too, and in tmux with `set-clipboard on`), and
 * also tries the first clipboard program on the PATH (wl-copy, xclip, xsel,
 * pbcopy, clip.exe). A terminal never says whether it took OSC 52, so when no
 * program took the text either, it is also saved to a file whose path the
 * screen shows (in a new private directory under the temporary one): something
 * always works.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface Copied {
  /** The program that took the text, when one did. */
  program?: string
  /** Where the text was also saved, when no program took it. */
  file?: string
}

/** OSC 52 for `text`, wrapped for tmux's passthrough when running inside tmux. */
export function osc52(text: string, env: Record<string, string | undefined> = process.env): string {
  const sequence = `\u001B]52;c;${Buffer.from(text, 'utf8').toString('base64')}\u0007`
  return env.TMUX ? `\u001BPtmux;${sequence.replace(/\u001B/g, '\u001B\u001B')}\u001B\\` : sequence
}

export const PROGRAMS: { command: string; args: string[]; when?: (env: Record<string, string | undefined>) => boolean }[] = [
  { command: 'wl-copy', args: [], when: (env) => Boolean(env.WAYLAND_DISPLAY) },
  { command: 'xclip', args: ['-selection', 'clipboard'], when: (env) => Boolean(env.DISPLAY) },
  { command: 'xsel', args: ['--clipboard', '--input'], when: (env) => Boolean(env.DISPLAY) },
  { command: 'pbcopy', args: [], when: () => process.platform === 'darwin' },
  { command: 'clip.exe', args: [] },
]

export interface ClipboardDeps {
  write: (sequence: string) => void
  run: (command: string, args: string[], input: string) => boolean
  save: (name: string, text: string) => string
  env: Record<string, string | undefined>
}

/**
 * Save `text` as `name` in a new directory of its own, readable by you only, so
 * nothing someone else put at a known path in the shared temporary directory
 * (a symlink to one of your files) is ever written through. Returns the file.
 */
export function saveCopy(name: string, text: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'reviewkit-copy-')), name)
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
  return file
}

const realDeps = (): ClipboardDeps => ({
  write: (sequence) => { process.stdout.write(sequence) },
  run: (command, args, input) => {
    const result = spawnSync(command, args, { input, stdio: ['pipe', 'ignore', 'ignore'], timeout: 2000 })
    return !result.error && result.status === 0
  },
  save: saveCopy,
  env: process.env,
})

/** Copy `text`; `name` is the file it is saved as when no clipboard program took it. */
export function copyText(text: string, name: string, deps: ClipboardDeps = realDeps()): Copied {
  if (deps.env.TERM !== 'dumb') deps.write(osc52(text, deps.env))
  for (const program of PROGRAMS) {
    if (program.when && !program.when(deps.env)) continue
    if (deps.run(program.command, program.args, text)) return { program: program.command }
  }
  return { file: deps.save(name, text) }
}

/** What the status bar says once `what` is copied (`as`: how, ` as Markdown`), or where it also went when no program took it. */
export function copiedMessage(what: string, result: Copied, as = ''): string {
  return result.program ? `copied ${what}${as}` : `copied ${what} via OSC 52 · also in ${result.file}`
}
