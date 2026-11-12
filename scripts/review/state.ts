/**
 * ReviewKit's own records: review runs, their stages, findings, the files they wrote, and
 * what each review cost. One SQLite file per repository, shared by all its
 * worktrees: `<git common dir>/reviewkit/state.db`. Nothing tracked changes.
 *
 * Internal: the schema can change between versions. Only `review.json` (the
 * review spec, #1) is a contract for other tools.
 *
 * `node:sqlite` is loaded when a database opens, not at import, so commands
 * that never touch it don't load it.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { validateReviewArtifacts } from './check-review'
import type { UsageSample } from './depth'
import type { Scope } from './scope'
import {
  AFTER,
  refusal,
  runId,
  STAGES,
  workspaceOf,
  type RunState,
  type Stage,
  type StageAction,
  type StageRow,
  type StageState,
} from './runs'

export type Db = DatabaseSync

const MIGRATIONS: (string | ((db: Db) => void))[] = [`
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  pr INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  root TEXT NOT NULL,
  base TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  head TEXT NOT NULL,
  level TEXT NOT NULL,
  incremental INTEGER NOT NULL,
  previous TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (pr, seq)
);
CREATE UNIQUE INDEX one_active_run ON runs (pr, base, head) WHERE state = 'active';
CREATE TABLE stages (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_at TEXT,
  ended_at TEXT,
  PRIMARY KEY (run, stage)
);
CREATE TABLE artifacts (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run, path)
);
CREATE TABLE usage (
  run TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  diff_bytes INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL
);
`, `
CREATE TABLE findings (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  finding_id TEXT NOT NULL,
  category TEXT NOT NULL,
  risk TEXT NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  quote TEXT NOT NULL,
  rule TEXT NOT NULL,
  evidence TEXT NOT NULL,
  PRIMARY KEY (run, finding_id)
);
`, `
ALTER TABLE runs ADD COLUMN scope_json TEXT;
`, `
ALTER TABLE stages ADD COLUMN model TEXT;
`, `
ALTER TABLE runs ADD COLUMN mode TEXT NOT NULL DEFAULT 'interactive' CHECK (mode IN ('interactive', 'headless'));
CREATE INDEX runs_pr_head ON runs (pr, head);
CREATE TABLE review_queue (
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pr, head)
);
INSERT OR IGNORE INTO review_queue (pr, head, completed)
  SELECT r.pr, r.head, 1 FROM runs r JOIN stages s ON s.run = r.id
  WHERE r.state <> 'abandoned' AND s.stage = 'report' AND s.state = 'done';
`, `
ALTER TABLE runs ADD COLUMN headless_lease_until INTEGER;
CREATE TABLE run_sequences (pr INTEGER PRIMARY KEY, seq INTEGER NOT NULL);
INSERT INTO run_sequences (pr, seq) SELECT pr, MAX(seq) FROM runs GROUP BY pr;
-- Earlier headless launches could record completion before validating their artifacts.
DELETE FROM review_queue AS q WHERE completed = 1
  AND EXISTS (SELECT 1 FROM runs r WHERE r.pr = q.pr AND r.head = q.head AND r.mode = 'headless' AND r.state = 'active')
  AND NOT EXISTS (
    SELECT 1 FROM runs r JOIN stages s ON s.run = r.id
    WHERE r.pr = q.pr AND r.head = q.head AND s.stage = 'report' AND s.state = 'done'
      AND (r.state = 'finished' OR (r.state = 'active' AND r.mode = 'interactive'))
  );
UPDATE runs SET headless_lease_until = 0 WHERE mode = 'headless' AND state = 'active';
`, recoverLegacyHeadlessReviews]
const SCHEMA_VERSION = MIGRATIONS.length

/** The database for the repository at `root`. `REVIEWKIT_STATE_DB` overrides it, for tests. */
export function dbPath(root: string): string {
  if (process.env.REVIEWKIT_STATE_DB) return process.env.REVIEWKIT_STATE_DB
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim()
  return join(common, 'reviewkit', 'state.db')
}

export function openDb(path: string): Db {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const schemaVersion = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  try {
    // A subagent and the coordinator write at the same time: wait for the lock instead of failing.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    enableWal(db)
    const version = schemaVersion()
    if (version > SCHEMA_VERSION) {
      throw new Error(`${path} was written by a newer ReviewKit (schema ${version}); update ReviewKit`)
    }
    if (version < SCHEMA_VERSION) {
      transaction(db, () => {
        // Another process may have migrated it while we waited for the lock.
        for (let v = schemaVersion(); v < SCHEMA_VERSION; v++) {
          const migrate = MIGRATIONS[v]
          if (typeof migrate === 'string') db.exec(migrate)
          else migrate(db)
          db.exec(`PRAGMA user_version = ${v + 1};`)
        }
      })
    }
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function enableWal(db: Db): void {
  // Two first-time openers can contend while changing journal mode. SQLite can
  // return BUSY here without running its busy handler, even with a timeout set.
  const deadline = Date.now() + 5000
  const pause = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL;')
      return
    } catch (error) {
      const code = ((error as { errcode?: number }).errcode ?? 0) & 0xff
      if ((code !== 5 && code !== 6) || Date.now() >= deadline) throw error
      Atomics.wait(pause, 0, 0, 25)
    }
  }
}

/** Run `fn` holding the write lock, so a check and the write it guards can't interleave with another session. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const now = () => new Date().toISOString()

export interface Run {
  id: string
  pr: number
  seq: number
  /** The worktree the run was started in: its workspace is under it. */
  root: string
  base: string
  mergeBase: string
  head: string
  level: string
  incremental: boolean
  mode: 'interactive' | 'headless'
  /** Present until the launcher validates and publishes Phase A. */
  headlessLeaseUntil?: number
  previous: string | null
  /** Null means no stated scope. Undefined means the run predates scope checks. */
  scope?: Scope | null
  state: RunState
  createdAt: string
  finishedAt: string | null
  /** The run's folder, relative to `root`. */
  workspace: string
}

interface RunRow {
  id: string
  pr: number
  seq: number
  root: string
  base: string
  merge_base: string
  head: string
  level: string
  incremental: number
  mode: Run['mode']
  headless_lease_until: number | null
  previous: string | null
  scope_json: string | null
  state: RunState
  created_at: string
  finished_at: string | null
}

const toRun = (r: RunRow): Run => ({
  id: r.id,
  pr: r.pr,
  seq: r.seq,
  root: r.root,
  base: r.base,
  mergeBase: r.merge_base,
  head: r.head,
  level: r.level,
  incremental: r.incremental === 1,
  mode: r.mode,
  ...(r.headless_lease_until === null ? {} : { headlessLeaseUntil: r.headless_lease_until }),
  previous: r.previous,
  ...(r.scope_json === null ? {} : { scope: JSON.parse(r.scope_json) as Scope | null }),
  state: r.state,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
  workspace: workspaceOf(r.pr, r.seq),
})

export function getRun(db: Db, id: string): Run | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined
  return row && toRun(row)
}

/** A PR's runs, newest first. */
export function runsOf(db: Db, pr: number): Run[] {
  return (db.prepare('SELECT * FROM runs WHERE pr = ? ORDER BY seq DESC').all(pr) as unknown as RunRow[]).map(toRun)
}

export function stagesOf(db: Db, id: string): (StageRow & { startedAt: string | null; endedAt: string | null; model: string | null })[] {
  const rows = db.prepare('SELECT stage, state, reason, started_at, ended_at, model FROM stages WHERE run = ?').all(id) as unknown as {
    stage: Stage
    state: StageState
    reason: string | null
    started_at: string | null
    ended_at: string | null
    model: string | null
  }[]
  return STAGES.map((stage) => {
    const r = rows.find((row) => row.stage === stage)
    return {
      stage, state: r?.state ?? 'pending', reason: r?.reason ?? null,
      startedAt: r?.started_at ?? null, endedAt: r?.ended_at ?? null, model: r?.model ?? null,
    }
  })
}

export interface StartRun {
  pr: number
  root: string
  base: string
  mergeBase: string
  head: string
  level: string
  incremental: boolean
  mode?: Run['mode']
  previous: string | null
  scope?: Scope | null
  /** Stages this run won't do, decided up front from the level and the reviewer's settings. */
  skip: Partial<Record<Stage, string>>
}

type ExistingHead = { active: Run } | { reviewed: Run } | { skipped: 'reviewed'; head: string }
export type StartResult = { started: Run } | ExistingHead

const HEADLESS_LEASE_MS = 120_000
export const HEADLESS_HEARTBEAT_MS = 20_000

/** Find completed reviews across comparison bases, including receipts left by cleanup. */
export function reviewOfHead(db: Db, pr: number, head: string): ExistingHead | undefined {
  const row = db.prepare(
    `SELECT r.*, COALESCE(s.state = 'done', 0) AND r.headless_lease_until IS NULL AS reviewed FROM runs r
     LEFT JOIN stages s ON s.run = r.id AND s.stage = 'report'
     WHERE r.pr = ? AND r.head = ? AND r.state <> 'abandoned'
       AND (r.headless_lease_until IS NULL OR r.headless_lease_until > ?)
     ORDER BY reviewed DESC, r.seq DESC LIMIT 1`,
  ).get(pr, head, Date.now()) as (RunRow & { reviewed: number }) | undefined
  if (row?.reviewed) return { reviewed: toRun(row) }
  if (db.prepare('SELECT 1 FROM review_queue WHERE pr = ? AND head = ? AND completed = 1').get(pr, head)) {
    return { skipped: 'reviewed', head }
  }
  if (row?.state === 'active') return { active: toRun(row) }
}

export type QueuedReview = { pr: number; head: string }

/** Keep completion receipts after closed PR workspaces are cleaned up. */
function completeReview(db: Db, { pr, head }: QueuedReview): void {
  db.prepare(
    'INSERT INTO review_queue (pr, head, completed) VALUES (?, ?, 1) ON CONFLICT (pr, head) DO UPDATE SET completed = 1',
  ).run(pr, head)
}

function recoverLegacyHeadlessReviews(db: Db): void {
  // v6 expired all pre-lease runs because the old receipt was written before
  // validation. Recheck each surviving report before restoring its receipt.
  const legacy = db.prepare(
    `SELECT r.* FROM runs r JOIN stages s ON s.run = r.id
     WHERE r.mode = 'headless' AND r.state = 'active' AND r.headless_lease_until = 0
       AND s.stage = 'report' AND s.state = 'done'`,
  ).all() as unknown as RunRow[]
  for (const row of legacy) {
    const run = toRun(row)
    try { validateReviewArtifacts(db, run) } catch { continue }
    completeReview(db, run)
    db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE id = ?').run(run.id)
  }
}

export function renewHeadlessLease(db: Db, id: string): boolean {
  const at = Date.now()
  return db.prepare(
    "UPDATE runs SET headless_lease_until = ? WHERE id = ? AND state = 'active' AND headless_lease_until > ?",
  ).run(at + HEADLESS_LEASE_MS, id, at).changes === 1
}

export function publishHeadlessReview<T>(db: Db, id: string, validate: (run: Run) => T): T {
  return transaction(db, () => {
    const run = getRun(db, id)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now()) {
      throw new Refused(`run ${id} lost its headless claim`)
    }
    const output = validate(run)
    completeReview(db, run)
    db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE id = ?').run(id)
    return output
  })
}

export function releaseHeadlessClaim(db: Db, id: string): void {
  db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE id = ? AND state = 'active' AND headless_lease_until IS NOT NULL")
    .run(now(), id)
}

/** Record matching open heads before launching agents. Concurrent watchers share the run lock. */
export function enqueueReviews(db: Db, open: QueuedReview[], selected: QueuedReview[]): QueuedReview[] {
  return transaction(db, () => {
    const openHeads = new Map(open.map(({ pr, head }) => [pr, head]))
    const selectedPrs = new Set(selected.map(({ pr }) => pr))
    const enqueue = db.prepare('INSERT OR IGNORE INTO review_queue (pr, head) VALUES (?, ?)')
    const remove = db.prepare('DELETE FROM review_queue WHERE pr = ? AND head = ? AND completed = 0')
    for (const { pr, head } of selected) enqueue.run(pr, head)
    const pending = db.prepare('SELECT pr, head FROM review_queue WHERE completed = 0 ORDER BY rowid').all() as QueuedReview[]
    return pending.filter(({ pr, head }) => {
      if (openHeads.get(pr) === head) return selectedPrs.has(pr)
      remove.run(pr, head)
      return false
    })
  })
}

/**
 * Start a run, unless one is already active for this PR, base and head: then
 * return it untouched. `replace` abandons that run first (its session is gone).
 * The check and the insert hold one write lock, so two sessions can't both start.
 */
export function startRun(db: Db, start: StartRun, opts: { replace?: boolean } = {}): StartResult {
  return transaction(db, () => {
    db.prepare(
      "UPDATE runs SET state = 'abandoned', finished_at = ? WHERE pr = ? AND head = ? AND state = 'active' AND headless_lease_until <= ?",
    ).run(now(), start.pr, start.head, Date.now())
    if (start.mode === 'headless') {
      // Another launcher can complete the head while this one prepares its workspace.
      const existing = reviewOfHead(db, start.pr, start.head)
      if (existing) return existing
    }
    const owner = db.prepare(
      "SELECT * FROM runs WHERE pr = ? AND head = ? AND state = 'active' AND headless_lease_until IS NOT NULL ORDER BY seq DESC LIMIT 1",
    ).get(start.pr, start.head) as RunRow | undefined
    if (owner) return { active: toRun(owner) }
    const active = db
      .prepare("SELECT * FROM runs WHERE pr = ? AND base = ? AND head = ? AND state = 'active'")
      .get(start.pr, start.base, start.head) as RunRow | undefined
    if (active && !opts.replace) return { active: toRun(active) }
    if (active) db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE id = ?").run(now(), active.id)
    // An abandoned worker may still be unwinding after cleanup. Never reuse its run id.
    const { seq } = db.prepare(
      'INSERT INTO run_sequences (pr, seq) VALUES (?, 1) ON CONFLICT (pr) DO UPDATE SET seq = seq + 1 RETURNING seq',
    ).get(start.pr) as { seq: number }
    const id = runId(start.pr, seq)
    db.prepare(
      "INSERT INTO runs (id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, scope_json, mode, headless_lease_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)",
    ).run(id, start.pr, seq, start.root, start.base, start.mergeBase, start.head, start.level, start.incremental ? 1 : 0, start.previous, now(),
      start.scope === undefined ? null : JSON.stringify(start.scope), start.mode ?? 'interactive',
      start.mode === 'headless' ? Date.now() + HEADLESS_LEASE_MS : null)
    for (const [stage, reason] of Object.entries(start.skip)) {
      db.prepare("INSERT INTO stages (run, stage, state, reason, ended_at) VALUES (?, ?, 'skipped', ?, ?)").run(id, stage, reason ?? null, now())
    }
    return { started: getRun(db, id)! }
  })
}

/** Mark a run that failed to build its workspace, so it doesn't hold the lock on its head. */
export function abandonRun(db: Db, id: string): void {
  db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE id = ? AND state = 'active'").run(now(), id)
}

export class Refused extends Error {}

/**
 * Apply one stage step. Throws `Refused` with the reason when the step isn't
 * allowed (see runs.ts). Finishing the `finish` stage finishes the run.
 */
export function stageStep(
  db: Db, id: string, action: StageAction, stage: Stage, reason?: string,
  { beforeDone, model }: { beforeDone?: (run: Run) => void; model?: string } = {},
): Run {
  return transaction(db, () => {
    const run = getRun(db, id)
    if (!run) throw new Refused(`no run ${id}. \`reviewkit status <pr>\` lists a PR's runs`)
    if (run.headlessLeaseUntil !== undefined && run.state === 'active') {
      if (run.headlessLeaseUntil <= Date.now()) throw new Refused('the headless claim expired; start a new review')
      if (stage === 'finish') throw new Refused('wait for the headless launcher to validate Phase A')
    }
    const stages = stagesOf(db, id)
    const why = refusal(run.state, stages, action, stage)
    if (why) throw new Refused(why)
    if (action === 'skip' && stages.find((s) => s.stage === stage)?.state === 'skipped') return run // keeps its first reason
    if (action === 'done') beforeDone?.(run)
    const state = AFTER[action]
    const at = now()
    db.prepare(
      `INSERT INTO stages (run, stage, state, reason, started_at, ended_at, model) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run, stage) DO UPDATE SET state = excluded.state, reason = excluded.reason,
         started_at = COALESCE(excluded.started_at, started_at), ended_at = excluded.ended_at, model = excluded.model`,
    ).run(id, stage, state, reason ?? null, action === 'begin' ? at : null, action === 'begin' ? null : at,
      action === 'done' ? model ?? null : null)
    if (action === 'done' && stage === 'finish') {
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE id = ?").run(at, id)
    }
    if (action === 'done' && stage === 'report' && run.mode === 'interactive') completeReview(db, run)
    return getRun(db, id)!
  })
}

export const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

/** Record the hash of files in a run's workspace (paths relative to it), replacing earlier records of the same file. */
export function recordArtifacts(db: Db, run: Run, files: string[]): void {
  recordArtifactHashes(db, run, hashArtifacts(join(run.root, run.workspace), files))
}

export function hashArtifacts(directory: string, files: string[]): { path: string; sha256: string }[] {
  return files.flatMap((path) => {
    const file = join(directory, path)
    return existsSync(file) ? [{ path, sha256: sha256(file) }] : []
  })
}

export function recordArtifactHashes(db: Db, run: Run, artifacts: ReturnType<typeof hashArtifacts>): void {
  const save = db.prepare('INSERT INTO artifacts (run, path, sha256) VALUES (?, ?, ?) ON CONFLICT (run, path) DO UPDATE SET sha256 = excluded.sha256')
  for (const artifact of artifacts) save.run(run.id, artifact.path, artifact.sha256)
}

export function artifactsOf(db: Db, id: string): { path: string; sha256: string }[] {
  return db.prepare('SELECT path, sha256 FROM artifacts WHERE run = ? ORDER BY path').all(id) as unknown as { path: string; sha256: string }[]
}

/**
 * The finished run a `--since-last` run builds on: the PR's newest finished
 * run. The caller checks that its merge base still matches and its head is an
 * ancestor of the new head.
 */
export function lastFinished(db: Db, pr: number): Run | undefined {
  const row = db.prepare("SELECT * FROM runs WHERE pr = ? AND state = 'finished' ORDER BY seq DESC LIMIT 1").get(pr) as RunRow | undefined
  return row && toRun(row)
}

export function recordUsage(db: Db, id: string, sample: UsageSample): void {
  db.prepare(
    'INSERT INTO usage (run, level, diff_bytes, input_tokens) VALUES (?, ?, ?, ?) ON CONFLICT (run) DO UPDATE SET level = excluded.level, diff_bytes = excluded.diff_bytes, input_tokens = excluded.input_tokens',
  ).run(id, sample.level, sample.diffBytes, sample.inputTokens)
}

export function usageOf(db: Db, id: string): UsageSample | undefined {
  const row = db.prepare('SELECT level, diff_bytes, input_tokens FROM usage WHERE run = ?').get(id) as
    | { level: UsageSample['level']; diff_bytes: number; input_tokens: number }
    | undefined
  return row && { level: row.level, diffBytes: row.diff_bytes, inputTokens: row.input_tokens }
}

/** The cost of past reviews here: one sample per PR, from its newest finished run that recorded one. `except` leaves a PR out. */
export function usageHistory(db: Db, except?: number): UsageSample[] {
  const rows = db
    .prepare(
      `SELECT u.level, u.diff_bytes, u.input_tokens FROM usage u JOIN runs r ON r.id = u.run
       WHERE r.state = 'finished' AND r.pr IS NOT ? AND u.input_tokens > 0 AND u.diff_bytes >= 0
         AND r.seq = (SELECT MAX(r2.seq) FROM runs r2 JOIN usage u2 ON u2.run = r2.id WHERE r2.pr = r.pr AND r2.state = 'finished')`,
    )
    .all(except ?? null) as unknown as { level: UsageSample['level']; diff_bytes: number; input_tokens: number }[]
  return rows.map((r) => ({ level: r.level, diffBytes: r.diff_bytes, inputTokens: r.input_tokens }))
}

/** Delete the records of these PRs' runs in the worktree at `root`, with their stages, findings, files and usage. Returns how many runs went. */
export function deletePrs(db: Db, root: string, prs: number[]): number {
  if (!prs.length) return 0
  return transaction(db, () => {
    let n = 0
    for (const pr of prs) n += Number(db.prepare('DELETE FROM runs WHERE pr = ? AND root = ?').run(pr, root).changes)
    return n
  })
}

/** Every PR with a run recorded in the worktree at `root`. */
export function recordedPrs(db: Db, root: string): number[] {
  return (db.prepare('SELECT DISTINCT pr FROM runs WHERE root = ? ORDER BY pr').all(root) as unknown as { pr: number }[]).map((r) => r.pr)
}

/** Where a run's files are, as the current worktree should name them: relative when it's this worktree, else absolute. */
export const workspaceFrom = (run: Run, root: string) => (run.root === root ? run.workspace : join(run.root, run.workspace))
