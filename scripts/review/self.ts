/**
 * Running this CLI again in a child process: the TUI's doctor, start preview,
 * run commands and token measurement (scripts/tui), and the mutation check's
 * timed test runs (mutation-check.ts). The program is always
 * `process.execPath`; selfArgs gives what follows it.
 *
 * Under Node that is Node's flags and the CLI bundle, then the command. In an
 * executable compiled with `bun build --compile`, process.execPath is
 * ReviewKit itself, which takes the command alone: a Node flag or a bundle
 * path would read as an unknown command.
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Whether this code runs inside a compiled executable: Bun serves its modules from a virtual folder (`/$bunfs/` on POSIX, `~BUN` on Windows). */
export const compiled = /[\\/]\$bunfs[\\/]|[\\/]~BUN[\\/]/.test(import.meta.url)

/** The CLI bundle: beside this file in dist/, or the clone's dist/reviewkit.mjs when run from scripts/review or scripts/tui (tests). */
export function cliBundle(from = dirname(fileURLToPath(import.meta.url))): string {
  const file = [join(from, 'reviewkit.mjs'), join(from, '..', '..', 'dist', 'reviewkit.mjs')].find((path) => existsSync(path))
  if (!file) throw new Error('reviewkit: dist/reviewkit.mjs not found; run pnpm build')
  return file
}

/**
 * The arguments that run `reviewkit <args>` with `process.execPath`. `bundle`
 * overrides the CLI bundle under Node (tests); a compiled executable has none.
 */
export function selfArgs(args: readonly string[], bundle?: string): string[] {
  if (compiled) return [...args]
  return ['--disable-warning=ExperimentalWarning', bundle ?? cliBundle(), ...args]
}
