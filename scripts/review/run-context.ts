import { usageError } from './args'
import { git } from './proc'
import { parseRunId } from './runs'
import { openRepoDb, type Db } from './db'
import { getRun, type Run } from './run-records'

/** The top of the git repository the command runs in, or an error that says to run it inside one. */
export function repoRoot(): string {
  try {
    return git(['rev-parse', '--show-toplevel'], { cwd: process.cwd(), stderr: 'pipe' })
  } catch {
    throw new Error(`${process.cwd()} is not inside a git repository. Run reviewkit from the repository under review`)
  }
}

/** The top of the git repository the command runs in, or undefined outside one. */
export function tryRepoRoot(): string | undefined {
  try {
    return repoRoot()
  } catch {
    return undefined
  }
}

/** Open the database and find a run by id, or exit with why not. */
export function openRun(id: string): { db: Db; repo: number; run: Run; root: string } {
  if (!parseRunId(id)) usageError(`not a run id: ${id}. Run ids look like 42-1 or commit-0123456789ab-1; \`reviewkit status <pr|target>\` lists them`)
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  const run = getRun(db, repo, id)
  if (!run) {
    db.close()
    console.error(`reviewkit: no run ${id} in this repository. \`reviewkit status ${parseRunId(id)!.pr ?? parseRunId(id)!.target}\` lists its target's runs`)
    process.exit(1)
  }
  return { db, repo, run, root }
}
