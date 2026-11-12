/**
 * ReviewKit's own records: review runs, their stages, findings, the files they wrote, and
 * what each review cost. One SQLite file per user, in the data folder
 * (repo.ts), shared by every repository: each run belongs to a repo row, so
 * PR numbers from different repos don't collide. Nothing tracked changes.
 *
 * Runs have an integer `key`; their `<pr>-<seq>` id is what people type, and
 * is unique only within its repo. Stages, files, findings and usage reference
 * the key, so only lookups by id or PR need the repo.
 *
 * Internal: the schema can change between versions. Only `review.json` (the
 * review spec, #1) is a contract for other tools.
 *
 * `node:sqlite` is loaded when a database opens, not at import, so commands
 * that never touch it don't load it.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { validateReviewArtifacts } from './check-review'
import type { UsageSample } from './depth'
import { dbPath, legacyDbPath, repoIdentity, type RepoIdentity } from './repo'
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

/** Which repo an old database's rows belong to, when a migration has to assign them one. */
export interface OpenContext {
  identity: RepoIdentity
  root: string
}

const MIGRATIONS: (string | ((db: Db, ctx?: OpenContext) => void))[] = [`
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
`,
// v7 recovered headless reviews; it now runs at the end of v8, against the per-repo schema.
'', perRepo]
export const SCHEMA_VERSION = MIGRATIONS.length

/**
 * v8: one database per user. Adds `repos`, gives runs an integer key and a
 * repo, and rebuilds every table that referenced a run's id. Rows already
 * here belong to the repo being opened: before v8 a database held one repo.
 */
function perRepo(db: Db, ctx?: OpenContext): void {
  db.exec(`
CREATE TABLE repos (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  remote TEXT,
  root_commit TEXT,
  last_root TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE legacy_imports (
  path TEXT PRIMARY KEY,
  repo INTEGER NOT NULL REFERENCES repos (id),
  runs INTEGER NOT NULL,
  imported_at TEXT NOT NULL
);`)
  const { n } = db.prepare(
    'SELECT (SELECT COUNT(*) FROM runs) + (SELECT COUNT(*) FROM review_queue) + (SELECT COUNT(*) FROM run_sequences) AS n',
  ).get() as { n: number }
  if (n && !ctx) throw new Error('this database predates per-repo records: open it from its repository (openRepoDb) to upgrade it')
  const repo = n ? ensureRepo(db, ctx!.identity, ctx!.root) : null
  db.exec(`
CREATE TABLE runs_v8 (
  key INTEGER PRIMARY KEY,
  repo INTEGER NOT NULL REFERENCES repos (id),
  id TEXT NOT NULL,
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
  scope_json TEXT,
  mode TEXT NOT NULL DEFAULT 'interactive' CHECK (mode IN ('interactive', 'headless')),
  headless_lease_until INTEGER,
  UNIQUE (repo, id),
  UNIQUE (repo, pr, seq)
);
CREATE TABLE stages_v8 (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_at TEXT,
  ended_at TEXT,
  model TEXT,
  PRIMARY KEY (run, stage)
);
CREATE TABLE artifacts_v8 (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run, path)
);
CREATE TABLE usage_v8 (
  run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
  level TEXT NOT NULL,
  diff_bytes INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL
);
CREATE TABLE findings_v8 (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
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
CREATE TABLE review_queue_v8 (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, pr, head)
);
CREATE TABLE run_sequences_v8 (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repo, pr)
);`)
  db.prepare(`INSERT INTO runs_v8 (repo, id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, finished_at, scope_json, mode, headless_lease_until)
    SELECT ?, id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, finished_at, scope_json, mode, headless_lease_until
    FROM runs ORDER BY rowid`).run(repo)
  // Rows are copied in their old order: findings are listed by rowid.
  db.exec(`
INSERT INTO stages_v8 SELECT r.key, s.stage, s.state, s.reason, s.started_at, s.ended_at, s.model FROM stages s JOIN runs_v8 r ON r.id = s.run ORDER BY s.rowid;
INSERT INTO artifacts_v8 SELECT r.key, a.path, a.sha256 FROM artifacts a JOIN runs_v8 r ON r.id = a.run ORDER BY a.rowid;
INSERT INTO usage_v8 SELECT r.key, u.level, u.diff_bytes, u.input_tokens FROM usage u JOIN runs_v8 r ON r.id = u.run;
INSERT INTO findings_v8 SELECT r.key, f.finding_id, f.category, f.risk, f.path, f.start_line, f.end_line, f.quote, f.rule, f.evidence
  FROM findings f JOIN runs_v8 r ON r.id = f.run ORDER BY f.rowid;`)
  db.prepare('INSERT INTO review_queue_v8 (repo, pr, head, completed) SELECT ?, pr, head, completed FROM review_queue ORDER BY rowid').run(repo)
  db.prepare('INSERT INTO run_sequences_v8 (repo, pr, seq) SELECT ?, pr, seq FROM run_sequences').run(repo)
  // Foreign keys are off during migrations, so dropping runs doesn't cascade.
  db.exec(`
DROP TABLE stages; DROP TABLE artifacts; DROP TABLE usage; DROP TABLE findings; DROP TABLE runs;
DROP TABLE review_queue; DROP TABLE run_sequences;
ALTER TABLE runs_v8 RENAME TO runs;
ALTER TABLE stages_v8 RENAME TO stages;
ALTER TABLE artifacts_v8 RENAME TO artifacts;
ALTER TABLE usage_v8 RENAME TO usage;
ALTER TABLE findings_v8 RENAME TO findings;
ALTER TABLE review_queue_v8 RENAME TO review_queue;
ALTER TABLE run_sequences_v8 RENAME TO run_sequences;
CREATE UNIQUE INDEX one_active_run ON runs (repo, pr, base, head) WHERE state = 'active';
CREATE INDEX runs_pr_head ON runs (repo, pr, head);`)
  recoverLegacyHeadlessReviews(db)
}

/**
 * Open the database at `path`, migrating it to this version's schema. `ctx`
 * names the repository an old, single-repo database belongs to; openRepoDb
 * passes it. `target` stops at an older schema, for tests that build one.
 */
export function openDb(path: string, ctx?: OpenContext, target = SCHEMA_VERSION): Db {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const schemaVersion = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  try {
    // A subagent and the coordinator write at the same time: wait for the lock instead of failing.
    db.exec('PRAGMA busy_timeout = 5000;')
    enableWal(db)
    const version = schemaVersion()
    if (version > SCHEMA_VERSION) {
      throw new Error(`${path} was written by a newer ReviewKit (schema ${version}); update ReviewKit`)
    }
    if (version < target) {
      // Table rebuilds drop tables that others reference: with foreign keys on,
      // a drop deletes the rows that cascade from it. The pragma is a no-op
      // inside a transaction, so it goes off first and the check runs before commit.
      db.exec('PRAGMA foreign_keys = OFF;')
      transaction(db, () => {
        // Another process may have migrated it while we waited for the lock.
        for (let v = schemaVersion(); v < target; v++) {
          const migrate = MIGRATIONS[v]
          if (typeof migrate === 'string') db.exec(migrate)
          else migrate(db, ctx)
          db.exec(`PRAGMA user_version = ${v + 1};`)
        }
        const broken = db.prepare('PRAGMA foreign_key_check').all()
        if (broken.length) throw new Error(`migrating ${path} left ${broken.length} rows with a missing parent`)
      })
    }
    db.exec('PRAGMA foreign_keys = ON;')
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/**
 * The repo row for this identity: found by key, else a remote-less row with
 * the same root commit (the repo has since gained a remote), else a new one.
 * Records the worktree it was last opened from.
 */
export function ensureRepo(db: Db, identity: RepoIdentity, root: string): number {
  type Row = { id: number; key: string; remote: string | null; root_commit: string | null; last_root: string }
  let row = db.prepare('SELECT * FROM repos WHERE key = ?').get(identity.key) as Row | undefined
  if (!row && identity.remote && identity.rootCommit) {
    row = db.prepare('SELECT * FROM repos WHERE key = ? AND remote IS NULL').get(identity.rootCommit) as Row | undefined
  }
  if (!row) {
    return (db.prepare('INSERT INTO repos (key, remote, root_commit, last_root, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .get(identity.key, identity.remote, identity.rootCommit, root, now()) as { id: number }).id
  }
  if (row.key !== identity.key || row.remote !== identity.remote || row.last_root !== root || (identity.rootCommit && row.root_commit !== identity.rootCommit)) {
    db.prepare('UPDATE repos SET key = ?, remote = ?, root_commit = COALESCE(?, root_commit), last_root = ? WHERE id = ?')
      .run(identity.key, identity.remote, identity.rootCommit, root, row.id)
  }
  return row.id
}

/**
 * Open the user's database for the repository at `root`: its repo row, and
 * the clone's old database imported on first use (importLegacy). Every
 * command opens it this way.
 */
export function openRepoDb(root: string): { db: Db; repo: number } {
  // The common case, a known repo opened from the same worktree, needs only the remote.
  const quick = repoIdentity(root)
  let full: RepoIdentity | undefined
  const ctx: OpenContext = {
    root,
    get identity() {
      return (full ??= quick.remote && !quick.rootCommit ? repoIdentity(root, true) : quick)
    },
  }
  const path = dbPath()
  const db = openDb(path, ctx)
  try {
    const known = db.prepare('SELECT id FROM repos WHERE key = ? AND remote IS ? AND last_root = ?')
      .get(quick.key, quick.remote, root) as { id: number } | undefined
    const repo = known?.id ?? transaction(db, () => ensureRepo(db, ctx.identity, root))
    importLegacy(db, repo, ctx, path)
    return { db, repo }
  } catch (error) {
    db.close()
    throw error
  }
}

const samePath = (a: string, b: string) => {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : resolve(p))
  return real(a) === real(b)
}

interface LegacyRows {
  runs: (RunRow & { key: number })[]
  stages: Record<string, unknown>[]
  artifacts: Record<string, unknown>[]
  usage: Record<string, unknown>[]
  findings: Record<string, unknown>[]
  queue: { pr: number; head: string; completed: number }[]
  sequences: { pr: number; seq: number }[]
}

/**
 * Copy a clone's old database (`<git common dir>/reviewkit/state.db`) in
 * under its repo, once, then rename it `state.db.imported`. The copy is
 * read from a snapshot, migrated there, so the old file stays as it was.
 * A marker row, written in the same transaction as the copy, keeps a crash
 * before the rename from importing it twice.
 */
export function importLegacy(db: Db, repo: number, ctx: OpenContext, target: string): void {
  let legacy: string
  try {
    legacy = legacyDbPath(ctx.root)
  } catch {
    return
  }
  if (!existsSync(legacy) || samePath(legacy, target)) return
  const imported = () => db.prepare('SELECT 1 FROM legacy_imports WHERE path = ?').get(legacy) !== undefined
  if (!imported()) {
    const scratch = mkdtempSync(join(dirname(resolve(target)), '.import-'))
    try {
      const copy = join(scratch, 'state.db')
      snapshot(legacy, copy)
      const old = openDb(copy, ctx)
      let rows: LegacyRows
      try {
        rows = readLegacy(old)
      } finally {
        old.close()
      }
      transaction(db, () => {
        if (imported()) return
        copyLegacy(db, repo, rows)
        db.prepare('INSERT INTO legacy_imports (path, repo, runs, imported_at) VALUES (?, ?, ?, ?)').run(legacy, repo, rows.runs.length, now())
      })
    } catch (error) {
      console.error(`reviewkit: could not import ${legacy}; it stays where it is: ${(error as Error).message}`)
      return
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  }
  // Keep the old file beside the clone, renamed, unless an earlier import already did.
  if (existsSync(`${legacy}.imported`)) return
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      renameSync(legacy + suffix, `${legacy}.imported${suffix}`)
    } catch (error) {
      // Not there, or another process opening the repo renamed it first.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

/** A consistent copy of a live database, WAL included, without writing to it. */
function snapshot(from: string, to: string): void {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const src = new DatabaseSync(from, { readOnly: true })
  try {
    src.exec('PRAGMA busy_timeout = 5000;')
    src.prepare('VACUUM INTO ?').run(to)
  } finally {
    src.close()
  }
}

function readLegacy(old: Db): LegacyRows {
  const all = <T>(sql: string) => old.prepare(sql).all() as unknown as T[]
  return {
    runs: all('SELECT * FROM runs ORDER BY key'),
    stages: all('SELECT * FROM stages ORDER BY rowid'),
    artifacts: all('SELECT * FROM artifacts ORDER BY rowid'),
    usage: all('SELECT * FROM usage ORDER BY run'),
    findings: all('SELECT * FROM findings ORDER BY rowid'),
    queue: all('SELECT pr, head, completed FROM review_queue ORDER BY rowid'),
    sequences: all('SELECT pr, seq FROM run_sequences'),
  }
}

/**
 * Insert an old database's rows under `repo`. Another clone of the same repo
 * may have imported runs with the same ids: those get the next free seq (and
 * an active one is abandoned, since its workspace is named by its old id).
 */
function copyLegacy(db: Db, repo: number, rows: LegacyRows): void {
  const keys = new Map<number, number>()
  const ids = new Map<string, string>()
  const taken = db.prepare('SELECT 1 FROM runs WHERE repo = ? AND pr = ? AND seq = ?')
  // Past every seq this PR has used or reserved here.
  const next = db.prepare(
    `SELECT MAX(COALESCE((SELECT seq FROM run_sequences WHERE repo = ? AND pr = ?), 0),
                COALESCE((SELECT MAX(seq) FROM runs WHERE repo = ? AND pr = ?), 0)) + 1 AS seq`,
  )
  const reserve = db.prepare(
    `INSERT INTO run_sequences (repo, pr, seq) VALUES (?, ?, ?)
     ON CONFLICT (repo, pr) DO UPDATE SET seq = MAX(seq, excluded.seq) RETURNING seq`,
  )
  const insert = db.prepare(
    `INSERT INTO runs (repo, id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, finished_at, scope_json, mode, headless_lease_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING key`,
  )
  for (const r of rows.runs) {
    let { seq, state, finished_at } = r
    if (taken.get(repo, r.pr, seq)) {
      seq = (next.get(repo, r.pr, repo, r.pr) as { seq: number }).seq
      if (state === 'active') {
        state = 'abandoned'
        finished_at = now()
      }
    }
    const id = runId(r.pr, seq)
    ids.set(r.id, id)
    const previous = r.previous === null ? null : ids.get(r.previous) ?? r.previous
    const { key } = insert.get(repo, id, r.pr, seq, r.root, r.base, r.merge_base, r.head, r.level, r.incremental, previous, state,
      r.created_at, finished_at, r.scope_json, r.mode, r.headless_lease_until) as { key: number }
    keys.set(r.key, key)
    reserve.get(repo, r.pr, seq)
  }
  const copy = (table: string, rowsOf: Record<string, unknown>[]) => {
    if (!rowsOf.length) return
    const columns = Object.keys(rowsOf[0])
    const save = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
    for (const row of rowsOf) {
      save.run(...columns.map((c) => (c === 'run' ? keys.get(row.run as number)! : row[c]) as string | number | null))
    }
  }
  copy('stages', rows.stages)
  copy('artifacts', rows.artifacts)
  copy('usage', rows.usage)
  copy('findings', rows.findings)
  const queue = db.prepare(
    `INSERT INTO review_queue (repo, pr, head, completed) VALUES (?, ?, ?, ?)
     ON CONFLICT (repo, pr, head) DO UPDATE SET completed = MAX(completed, excluded.completed)`,
  )
  for (const q of rows.queue) queue.run(repo, q.pr, q.head, q.completed)
  for (const s of rows.sequences) reserve.get(repo, s.pr, s.seq)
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
  /** Internal: what stages, files, findings and usage reference. */
  key: number
  repo: number
  /** `<pr>-<seq>`: what people type, unique within its repo. */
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
  key: number
  repo: number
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
  key: r.key,
  repo: r.repo,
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

/** A run by the id people type, in this repo. */
export function getRun(db: Db, repo: number, id: string): Run | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE repo = ? AND id = ?').get(repo, id) as RunRow | undefined
  return row && toRun(row)
}

function runByKey(db: Db, key: number): Run | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE key = ?').get(key) as RunRow | undefined
  return row && toRun(row)
}

/** A PR's runs in this repo, newest first. */
export function runsOf(db: Db, repo: number, pr: number): Run[] {
  return (db.prepare('SELECT * FROM runs WHERE repo = ? AND pr = ? ORDER BY seq DESC').all(repo, pr) as unknown as RunRow[]).map(toRun)
}

export function stagesOf(db: Db, run: number): (StageRow & { startedAt: string | null; endedAt: string | null; model: string | null })[] {
  const rows = db.prepare('SELECT stage, state, reason, started_at, ended_at, model FROM stages WHERE run = ?').all(run) as unknown as {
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
  repo: number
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
export function reviewOfHead(db: Db, repo: number, pr: number, head: string): ExistingHead | undefined {
  const row = db.prepare(
    `SELECT r.*, COALESCE(s.state = 'done', 0) AND r.headless_lease_until IS NULL AS reviewed FROM runs r
     LEFT JOIN stages s ON s.run = r.key AND s.stage = 'report'
     WHERE r.repo = ? AND r.pr = ? AND r.head = ? AND r.state <> 'abandoned'
       AND (r.headless_lease_until IS NULL OR r.headless_lease_until > ?)
     ORDER BY reviewed DESC, r.seq DESC LIMIT 1`,
  ).get(repo, pr, head, Date.now()) as (RunRow & { reviewed: number }) | undefined
  if (row?.reviewed) return { reviewed: toRun(row) }
  if (db.prepare('SELECT 1 FROM review_queue WHERE repo = ? AND pr = ? AND head = ? AND completed = 1').get(repo, pr, head)) {
    return { skipped: 'reviewed', head }
  }
  if (row?.state === 'active') return { active: toRun(row) }
}

export type QueuedReview = { pr: number; head: string }

/** Keep completion receipts after closed PR workspaces are cleaned up. */
function completeReview(db: Db, { repo, pr, head }: Run): void {
  db.prepare(
    'INSERT INTO review_queue (repo, pr, head, completed) VALUES (?, ?, ?, 1) ON CONFLICT (repo, pr, head) DO UPDATE SET completed = 1',
  ).run(repo, pr, head)
}

function recoverLegacyHeadlessReviews(db: Db): void {
  // v6 expired all pre-lease runs because the old receipt was written before
  // validation. Recheck each surviving report before restoring its receipt.
  const legacy = db.prepare(
    `SELECT r.* FROM runs r JOIN stages s ON s.run = r.key
     WHERE r.mode = 'headless' AND r.state = 'active' AND r.headless_lease_until = 0
       AND s.stage = 'report' AND s.state = 'done'`,
  ).all() as unknown as RunRow[]
  for (const row of legacy) {
    const run = toRun(row)
    try { validateReviewArtifacts(db, run) } catch { continue }
    completeReview(db, run)
    db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE key = ?').run(run.key)
  }
}

export function renewHeadlessLease(db: Db, run: number): boolean {
  const at = Date.now()
  return db.prepare(
    "UPDATE runs SET headless_lease_until = ? WHERE key = ? AND state = 'active' AND headless_lease_until > ?",
  ).run(at + HEADLESS_LEASE_MS, run, at).changes === 1
}

export function publishHeadlessReview<T>(db: Db, key: number, validate: (run: Run) => T): T {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now()) {
      throw new Refused(`run ${run?.id ?? key} lost its headless claim`)
    }
    const output = validate(run)
    completeReview(db, run)
    db.prepare('UPDATE runs SET headless_lease_until = NULL WHERE key = ?').run(key)
    return output
  })
}

export function releaseHeadlessClaim(db: Db, run: number): void {
  db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE key = ? AND state = 'active' AND headless_lease_until IS NOT NULL")
    .run(now(), run)
}

/** Record matching open heads before launching agents. Concurrent watchers share the run lock. Only this repo's queue. */
export function enqueueReviews(db: Db, repo: number, open: QueuedReview[], selected: QueuedReview[]): QueuedReview[] {
  return transaction(db, () => {
    const openHeads = new Map(open.map(({ pr, head }) => [pr, head]))
    const selectedPrs = new Set(selected.map(({ pr }) => pr))
    const enqueue = db.prepare('INSERT OR IGNORE INTO review_queue (repo, pr, head) VALUES (?, ?, ?)')
    const remove = db.prepare('DELETE FROM review_queue WHERE repo = ? AND pr = ? AND head = ? AND completed = 0')
    for (const { pr, head } of selected) enqueue.run(repo, pr, head)
    const pending = db.prepare('SELECT pr, head FROM review_queue WHERE repo = ? AND completed = 0 ORDER BY rowid').all(repo) as QueuedReview[]
    return pending.filter(({ pr, head }) => {
      if (openHeads.get(pr) === head) return selectedPrs.has(pr)
      remove.run(repo, pr, head)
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
    const { repo } = start
    db.prepare(
      "UPDATE runs SET state = 'abandoned', finished_at = ? WHERE repo = ? AND pr = ? AND head = ? AND state = 'active' AND headless_lease_until <= ?",
    ).run(now(), repo, start.pr, start.head, Date.now())
    if (start.mode === 'headless') {
      // Another launcher can complete the head while this one prepares its workspace.
      const existing = reviewOfHead(db, repo, start.pr, start.head)
      if (existing) return existing
    }
    const owner = db.prepare(
      "SELECT * FROM runs WHERE repo = ? AND pr = ? AND head = ? AND state = 'active' AND headless_lease_until IS NOT NULL ORDER BY seq DESC LIMIT 1",
    ).get(repo, start.pr, start.head) as RunRow | undefined
    if (owner) return { active: toRun(owner) }
    const active = db
      .prepare("SELECT * FROM runs WHERE repo = ? AND pr = ? AND base = ? AND head = ? AND state = 'active'")
      .get(repo, start.pr, start.base, start.head) as RunRow | undefined
    if (active && !opts.replace) return { active: toRun(active) }
    if (active) db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE key = ?").run(now(), active.key)
    // An abandoned worker may still be unwinding after cleanup. Never reuse its run id.
    const { seq } = db.prepare(
      'INSERT INTO run_sequences (repo, pr, seq) VALUES (?, ?, 1) ON CONFLICT (repo, pr) DO UPDATE SET seq = seq + 1 RETURNING seq',
    ).get(repo, start.pr) as { seq: number }
    const id = runId(start.pr, seq)
    const { key } = db.prepare(
      "INSERT INTO runs (repo, id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, scope_json, mode, headless_lease_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?) RETURNING key",
    ).get(repo, id, start.pr, seq, start.root, start.base, start.mergeBase, start.head, start.level, start.incremental ? 1 : 0, start.previous, now(),
      start.scope === undefined ? null : JSON.stringify(start.scope), start.mode ?? 'interactive',
      start.mode === 'headless' ? Date.now() + HEADLESS_LEASE_MS : null) as { key: number }
    for (const [stage, reason] of Object.entries(start.skip)) {
      db.prepare("INSERT INTO stages (run, stage, state, reason, ended_at) VALUES (?, ?, 'skipped', ?, ?)").run(key, stage, reason ?? null, now())
    }
    return { started: runByKey(db, key)! }
  })
}

/** Mark a run that failed to build its workspace, so it doesn't hold the lock on its head. */
export function abandonRun(db: Db, run: number): void {
  db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE key = ? AND state = 'active'").run(now(), run)
}

export class Refused extends Error {}

/**
 * Apply one stage step. Throws `Refused` with the reason when the step isn't
 * allowed (see runs.ts). Finishing the `finish` stage finishes the run.
 */
export function stageStep(
  db: Db, key: number, action: StageAction, stage: Stage, reason?: string,
  { beforeDone, model }: { beforeDone?: (run: Run) => void; model?: string } = {},
): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (!run) throw new Refused("no such run. `reviewkit status <pr>` lists a PR's runs")
    const id = run.key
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
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?").run(at, id)
    }
    if (action === 'done' && stage === 'report' && run.mode === 'interactive') completeReview(db, run)
    return runByKey(db, id)!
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
  for (const artifact of artifacts) save.run(run.key, artifact.path, artifact.sha256)
}

export function artifactsOf(db: Db, run: number): { path: string; sha256: string }[] {
  return db.prepare('SELECT path, sha256 FROM artifacts WHERE run = ? ORDER BY path').all(run) as unknown as { path: string; sha256: string }[]
}

/**
 * The finished run a `--since-last` run builds on: the PR's newest finished
 * run. The caller checks that its merge base still matches and its head is an
 * ancestor of the new head.
 */
export function lastFinished(db: Db, repo: number, pr: number): Run | undefined {
  const row = db.prepare("SELECT * FROM runs WHERE repo = ? AND pr = ? AND state = 'finished' ORDER BY seq DESC LIMIT 1").get(repo, pr) as RunRow | undefined
  return row && toRun(row)
}

export function recordUsage(db: Db, run: number, sample: UsageSample): void {
  db.prepare(
    'INSERT INTO usage (run, level, diff_bytes, input_tokens) VALUES (?, ?, ?, ?) ON CONFLICT (run) DO UPDATE SET level = excluded.level, diff_bytes = excluded.diff_bytes, input_tokens = excluded.input_tokens',
  ).run(run, sample.level, sample.diffBytes, sample.inputTokens)
}

export function usageOf(db: Db, run: number): UsageSample | undefined {
  const row = db.prepare('SELECT level, diff_bytes, input_tokens FROM usage WHERE run = ?').get(run) as
    | { level: UsageSample['level']; diff_bytes: number; input_tokens: number }
    | undefined
  return row && { level: row.level, diffBytes: row.diff_bytes, inputTokens: row.input_tokens }
}

/** The cost of past reviews in this repo: one sample per PR, from its newest finished run that recorded one. `except` leaves a PR out. */
export function usageHistory(db: Db, repo: number, except?: number): UsageSample[] {
  const rows = db
    .prepare(
      `SELECT u.level, u.diff_bytes, u.input_tokens FROM usage u JOIN runs r ON r.key = u.run
       WHERE r.repo = ? AND r.state = 'finished' AND r.pr IS NOT ? AND u.input_tokens > 0 AND u.diff_bytes >= 0
         AND r.seq = (SELECT MAX(r2.seq) FROM runs r2 JOIN usage u2 ON u2.run = r2.key WHERE r2.repo = r.repo AND r2.pr = r.pr AND r2.state = 'finished')`,
    )
    .all(repo, except ?? null) as unknown as { level: UsageSample['level']; diff_bytes: number; input_tokens: number }[]
  return rows.map((r) => ({ level: r.level, diffBytes: r.diff_bytes, inputTokens: r.input_tokens }))
}

/** Delete the records of these PRs' runs in the worktree at `root`, with their stages, findings, files and usage. Returns how many runs went. */
export function deletePrs(db: Db, repo: number, root: string, prs: number[]): number {
  if (!prs.length) return 0
  return transaction(db, () => {
    let n = 0
    for (const pr of prs) n += Number(db.prepare('DELETE FROM runs WHERE repo = ? AND pr = ? AND root = ?').run(repo, pr, root).changes)
    return n
  })
}

/** Every PR with a run recorded in the worktree at `root`. */
export function recordedPrs(db: Db, repo: number, root: string): number[] {
  return (db.prepare('SELECT DISTINCT pr FROM runs WHERE repo = ? AND root = ? ORDER BY pr').all(repo, root) as unknown as { pr: number }[]).map((r) => r.pr)
}

/** What `purge` removes from this repo's records: unfinished runs, and with `history` finished ones too. */
export function purgeable(db: Db, repo: number, history: boolean): { unfinished: number; finished: number } {
  const count = (finished: boolean) => (db.prepare(
    `SELECT COUNT(*) AS n FROM runs WHERE repo = ? AND (state = 'finished') = ?`,
  ).get(repo, finished ? 1 : 0) as { n: number }).n
  return { unfinished: count(false), finished: history ? count(true) : 0 }
}

/**
 * Remove this repo's unfinished runs and its pending review queue. With
 * `history`, also its finished runs, completion receipts and run numbering.
 * Finished runs keep their stages, findings and usage otherwise. Other
 * repos' rows are never touched.
 */
export function purgeRepo(db: Db, repo: number, history: boolean): void {
  transaction(db, () => {
    if (history) {
      db.prepare('DELETE FROM runs WHERE repo = ?').run(repo)
      db.prepare('DELETE FROM review_queue WHERE repo = ?').run(repo)
      db.prepare('DELETE FROM run_sequences WHERE repo = ?').run(repo)
    } else {
      db.prepare("DELETE FROM runs WHERE repo = ? AND state <> 'finished'").run(repo)
      db.prepare('DELETE FROM review_queue WHERE repo = ? AND completed = 0').run(repo)
    }
  })
}

/** Where a run's files are, as the current worktree should name them: relative when it's this worktree, else absolute. */
export const workspaceFrom = (run: Run, root: string) => (run.root === root ? run.workspace : join(run.root, run.workspace))
