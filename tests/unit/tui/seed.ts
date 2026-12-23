import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoKey } from '../../../scripts/review/repo'
import type { Stage, StageAction } from '../../../scripts/review/runs'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { ensureRepo, openDb } from '../../../scripts/review/db'
import { type Run, type RunConfig } from '../../../scripts/review/run-records'
import { saveReview } from '../review/record'
import { stageStep, startRun } from '../../../scripts/review/run-lifecycle'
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
 * Record a finished run of PR 7 (or `pr`) holding `review`, as a review's stages would:
 * started, the report done, the review kept in the database, then finished.
 * `finish: false` leaves it active.
 */
export function seedRun(dbFile: string, root: string, review: Review, { finish = true, head = 'h1', mergeBase = 'b', pr = 7 } = {}): Run {
  const db = openDb(dbFile)
  try {
    const repo = ensureRepo(db, repoKey(root))
    const started = startRun(db, { repo, pr, root, base: mergeBase, mergeBase, head, level: 'standard', incremental: false, previous: null, skip: {} })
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
    saveReview(db, run.key, { review: { ...review, reviewId: run.id } })
    stageStep(db, run.key, 'done', 'finish')
    return run
  } finally {
    db.close()
  }
}

export interface ActiveRunOptions {
  head?: string
  level?: string
  /** A QA run (testing.ts). */
  testing?: boolean
  /** The soft input-token budget, or none. */
  tokens?: number | null
  revertCheck?: boolean
  mode?: Run['mode']
  skip?: Partial<Record<Stage, string>>
  /** The session that holds the run, as the headless launcher's run start records it. */
  session?: string
  /** The PR it reviews: 7 unless given. */
  pr?: number
}

/** A run of PR 7 still going, with a pinned config as `run start` records one; `step` then moves its stages. */
export function seedActive(dbFile: string, root: string, { head = 'h9', level = 'standard', testing = false, tokens = null, revertCheck = true, mode = 'interactive', skip = {}, session, pr = 7 }: ActiveRunOptions = {}): Run {
  const db = openDb(dbFile)
  try {
    const repo = ensureRepo(db, repoKey(root))
    const config: RunConfig = {
      schema: 1, version: 'test', host: 'claude', diffBytes: 1200, subagents: true,
      stages: { nearby: true, execute: true, handoff: true, revertCheck, verifyFindings: true },
      models: DEFAULT_SETTINGS.models,
      budget: { tokens, limits: DEFAULT_SETTINGS.budget.limits, headless: 'skip-optional' },
      ...(testing ? { purpose: 'testing' as const } : {}),
    }
    const started = startRun(db, { repo, pr, root, base: 'b', mergeBase: 'b', head, level, incremental: false, previous: null, skip, config, mode, ...(session ? { coordinatorSession: session } : {}) })
    if (!('started' in started)) throw new Error('expected a new run')
    return started.started
  } finally {
    db.close()
  }
}

/** One stage step on a seeded run, as `reviewkit stage begin|done|fail|skip` records it. */
export function step(dbFile: string, run: Run, action: StageAction, stage: Stage, reason?: string): void {
  const db = openDb(dbFile)
  try {
    stageStep(db, run.key, action, stage, reason)
  } finally {
    db.close()
  }
}
