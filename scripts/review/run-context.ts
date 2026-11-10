import { execFileSync } from 'node:child_process'
import { usageError } from './args'
import { parseRunId } from './runs'
import { dbPath, getRun, openDb, type Db, type Run } from './state'

export const repoRoot = () => execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()

/** Open the database and find a run by id, or exit with why not. */
export function openRun(id: string): { db: Db; run: Run; root: string } {
  if (!parseRunId(id)) usageError(`not a run id: ${id}. Run ids look like 42-1; \`reviewkit status <pr>\` lists them`)
  const root = repoRoot()
  const db = openDb(dbPath(root))
  const run = getRun(db, id)
  if (!run) {
    console.error(`reviewkit: no run ${id} in this repository. \`reviewkit status ${parseRunId(id)!.pr}\` lists that PR's runs`)
    process.exit(1)
  }
  return { db, run, root }
}
