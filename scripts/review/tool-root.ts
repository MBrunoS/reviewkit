/**
 * Where this installation lives, apart from cli.ts so a module the TUI bundle
 * loads (stage-spec.ts, by way of finishing a run) needn't load the CLI's
 * command table, which imports the TUI back (#153).
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The clone: the folder above this file (dist/ or scripts/review/) that holds skills/. */
export function toolRoot(from = dirname(fileURLToPath(import.meta.url))): string {
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'skills'))) return dir
    if (dirname(dir) === dir) return from
  }
}
