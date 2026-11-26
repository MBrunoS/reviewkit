import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoKey } from '../../../scripts/review/repo'
import { ensureRepo, openDb, saveReviewRecord, stageStep, startRun, type Run } from '../../../scripts/review/state'
import type { Review } from '../../../scripts/tui/model'

/** A git repository with an origin, so repoKey finds the same key the CLI will. */
export function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '--quiet')
  git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'task.ts'), Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n') + '\n')
  return dir
}

/**
 * Record a finished run of PR 7 holding `review`, as a review's stages would:
 * started, the report done, the review kept in the database, then finished.
 * `finish: false` leaves it active.
 */
export function seedRun(dbFile: string, root: string, review: Review, { finish = true, head = 'h1' } = {}): Run {
  const db = openDb(dbFile)
  try {
    const repo = ensureRepo(db, repoKey(root))
    const started = startRun(db, { repo, pr: 7, root, base: 'b', mergeBase: 'b', head, level: 'standard', incremental: false, previous: null, skip: {} })
    if (!('started' in started)) throw new Error('expected a new run')
    const run = started.started
    if (!finish) return run
    for (const stage of ['plan', 'explain', 'audit'] as const) {
      stageStep(db, run.key, 'begin', stage)
      stageStep(db, run.key, 'done', stage)
    }
    stageStep(db, run.key, 'skip', 'execute', 'off')
    stageStep(db, run.key, 'skip', 'nearby', 'off')
    stageStep(db, run.key, 'begin', 'report')
    stageStep(db, run.key, 'done', 'report')
    stageStep(db, run.key, 'skip', 'handoff', 'off')
    stageStep(db, run.key, 'begin', 'finish')
    saveReviewRecord(db, run.key, { review: { ...review, reviewId: run.id } })
    stageStep(db, run.key, 'done', 'finish')
    return run
  } finally {
    db.close()
  }
}
