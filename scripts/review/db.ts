/**
 * The state database itself: its schema and migrations, opening it, and the
 * helpers every query uses (`transaction`, `allRows`, `addAll`). One SQLite
 * file per user, in the data folder (repo.ts), shared by every repository:
 * each run belongs to a repo row, so PR numbers from different repos don't
 * collide. Nothing tracked changes.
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
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { reviewProblems, type Review } from './check-review'
import { dbPath, repoKey } from './repo'
import { prKey, prOf } from './target'
import { saveReviewRecord, toRun, type Run, type RunRow } from './run-records'
import { Refused } from './run-lifecycle'

export type Db = DatabaseSync

/**
 * Create the per-user database at the first supported version, then apply
 * the same review record upgrade used for an existing database.
 */
const SCHEMA = `
CREATE TABLE repos (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE runs (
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
CREATE UNIQUE INDEX one_active_run ON runs (repo, pr, base, head) WHERE state = 'active';
CREATE INDEX runs_pr_head ON runs (repo, pr, head);
CREATE TABLE stages (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_at TEXT,
  ended_at TEXT,
  model TEXT,
  PRIMARY KEY (run, stage)
);
CREATE TABLE artifacts (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run, path)
);
CREATE TABLE usage (
  run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
  level TEXT NOT NULL,
  diff_bytes INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL
);
CREATE TABLE findings (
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
CREATE TABLE review_queue (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, pr, head)
);
CREATE TABLE run_sequences (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repo, pr)
);
`
/** Above every version a per-clone or migrated database ever had, so none of them is mistaken for this one. */
const PER_USER_SCHEMA_VERSION = 9
const REVIEW_RECORDS_SCHEMA_VERSION = 10
const PR_CLEANUP_SCHEMA_VERSION = 11
const USAGE_COLLECTIONS_SCHEMA_VERSION = 12
const EVIDENCE_SCHEMA_VERSION = 13
const FINDING_STATUS_SCHEMA_VERSION = 14
const RUN_ESTIMATES_SCHEMA_VERSION = 15
const RUN_OWNERSHIP_SCHEMA_VERSION = 16
const RUN_SETUP_SCHEMA_VERSION = 17
const SETUP_SCOPE_SCHEMA_VERSION = 18
const STAGE_ATTEMPTS_SCHEMA_VERSION = 19
const INLINE_REASON_SCHEMA_VERSION = 20
const TARGETS_SCHEMA_VERSION = 21
const DISMISSAL_KINDS_SCHEMA_VERSION = 22
const WAITING_REASON_SCHEMA_VERSION = 23
const STAGE_OUTPUTS_SCHEMA_VERSION = 24
const RUN_TIMINGS_SCHEMA_VERSION = 25
const RUN_ACTIONS_SCHEMA_VERSION = 26
const PR_CODE_CONSENT_SCHEMA_VERSION = 27
export const SCHEMA_VERSION = PR_CODE_CONSENT_SCHEMA_VERSION

function reviewRecords(db: Db): void {
  db.exec(`
    CREATE TABLE review_records (
      run INTEGER PRIMARY KEY REFERENCES runs(key) ON DELETE CASCADE,
      record TEXT NOT NULL
    );
    CREATE INDEX run_baselines ON runs (repo, previous) WHERE previous IS NOT NULL;
  `)
  for (const row of db.prepare("SELECT * FROM runs WHERE state = 'finished'").iterate() as Iterable<unknown>) {
    const run = toRun(row as RunRow)
    const record = readLegacyReview(run)
    if (record.review || record.markdown !== undefined) saveReviewRecord(db, run.key, record)
  }
}

/** Recover reviews written before render inputs were saved in the database. */
function readLegacyReview(run: Run): { review?: Review; markdown?: string } {
  const ws = join(run.root, run.workspace)
  let review: Review | undefined
  let markdown: string | undefined
  try {
    const parsed = JSON.parse(readFileSync(join(ws, 'review.json'), 'utf8')) as Review
    if (!reviewProblems(parsed).length && (parsed.subject.kind ?? 'pullRequest') === 'pullRequest' && parsed.subject.pullRequest === run.pr &&
        parsed.subject.head === run.head && parsed.subject.base === run.base) review = parsed
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`reviewkit: could not import review.json for run ${run.id}: ${(error as Error).message}`)
    }
  }
  try {
    markdown = readFileSync(join(ws, 'report.md'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`reviewkit: could not import report.md for run ${run.id}: ${(error as Error).message}`)
    }
  }
  return { review, markdown }
}

/** Open the database at `path`, creating its tables if it's new. */
export function openDb(path: string): Db {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const schemaVersion = () => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  try {
    // A subagent and the coordinator write at the same time: wait for the lock instead of failing.
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
    enableWal(db)
    if (schemaVersion() !== SCHEMA_VERSION) {
      transaction(db, () => {
        // Another process may have upgraded it while we waited for the lock.
        const version = schemaVersion()
        if (version === SCHEMA_VERSION) return
        if (version !== 0 && (version < PER_USER_SCHEMA_VERSION || version > SCHEMA_VERSION)) {
          throw new Error(`${path} has schema ${version}, and this ReviewKit uses ${SCHEMA_VERSION}. Use a compatible ReviewKit version or move the database aside to start over`)
        }
        if (version === 0) db.exec(SCHEMA)
        if (version < REVIEW_RECORDS_SCHEMA_VERSION) reviewRecords(db)
        if (version < PR_CLEANUP_SCHEMA_VERSION) db.exec(`
          CREATE TABLE pr_cleanup (
            repo INTEGER NOT NULL REFERENCES repos (id),
            pr INTEGER NOT NULL,
            pid INTEGER NOT NULL,
            PRIMARY KEY (repo, pr)
          );
        `)
        if (version < USAGE_COLLECTIONS_SCHEMA_VERSION) db.exec(`
          ALTER TABLE runs ADD COLUMN config_json TEXT;
          CREATE TABLE usage_collections (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            record TEXT NOT NULL
          );
        `)
        if (version < EVIDENCE_SCHEMA_VERSION) db.exec(`
          CREATE TABLE evidence (
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            evidence_id TEXT NOT NULL,
            stage TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('source', 'command', 'unchecked')),
            test INTEGER NOT NULL,
            record TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (run, evidence_id)
          );
          CREATE TABLE run_budgets (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            tokens INTEGER,
            decision TEXT CHECK (decision IN ('continue', 'finish')),
            used INTEGER,
            updated_at TEXT NOT NULL
          );
        `)
        // Existing runs keep a null findings_tracked_at: their findings' status is unknown, not new.
        if (version < FINDING_STATUS_SCHEMA_VERSION) db.exec(`
          ALTER TABLE runs ADD COLUMN findings_tracked_at TEXT;
          CREATE TABLE finding_status (
            id INTEGER PRIMARY KEY,
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            finding_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('lifecycle', 'decision')),
            status TEXT NOT NULL CHECK (status IN ('new', 'still there', 'resolved', 'filed', 'dismissed')),
            track TEXT,
            fingerprint TEXT NOT NULL,
            rule TEXT NOT NULL,
            path TEXT,
            start_line INTEGER,
            end_line INTEGER,
            quote TEXT,
            evidence TEXT,
            models TEXT NOT NULL,
            reason TEXT,
            created_at TEXT NOT NULL,
            CHECK ((kind = 'lifecycle') = (status IN ('new', 'still there', 'resolved')))
          );
          CREATE INDEX finding_status_run ON finding_status (run, kind);
        `)
        if (version < RUN_ESTIMATES_SCHEMA_VERSION) db.exec(`
          CREATE TABLE run_estimates (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            record TEXT NOT NULL
          );
        `)
        if (version < RUN_OWNERSHIP_SCHEMA_VERSION) db.exec(`
          ALTER TABLE runs ADD COLUMN coordinator_session TEXT;
          ALTER TABLE runs ADD COLUMN waiting_for TEXT;
          ALTER TABLE runs ADD COLUMN disposition TEXT;
          ALTER TABLE runs ADD COLUMN disposition_at TEXT;
          ALTER TABLE runs ADD COLUMN disposition_detail TEXT;
          ALTER TABLE runs ADD COLUMN replaced_by TEXT;
        `)
        if (version < RUN_SETUP_SCHEMA_VERSION) db.exec('ALTER TABLE runs ADD COLUMN setup_pid INTEGER')
        if (version < SETUP_SCOPE_SCHEMA_VERSION) db.exec('ALTER TABLE runs ADD COLUMN setup_scope TEXT')
        // Stages begun before attempts have none: a new begin binds one.
        if (version < STAGE_ATTEMPTS_SCHEMA_VERSION) db.exec(`
          ALTER TABLE stages ADD COLUMN attempt TEXT;
          ALTER TABLE stages ADD COLUMN claimed_by TEXT;
          ALTER TABLE stages ADD COLUMN attempt_bound INTEGER NOT NULL DEFAULT 0;
        `)
        // Why a stage its spec routed to a subagent ran inline, as the coordinator reported it (#86).
        if (version < INLINE_REASON_SCHEMA_VERSION) db.exec('ALTER TABLE stages ADD COLUMN inline_reason TEXT')
        // Commit, range and uncommitted targets (#57, #58). Their runs keep the per-PR keying
        // with a negative number from `targets`, and `runs.target` names them. PR runs leave it null.
        if (version < TARGETS_SCHEMA_VERSION) db.exec(`
          ALTER TABLE runs ADD COLUMN target TEXT;
          CREATE TABLE targets (
            id INTEGER PRIMARY KEY,
            repo INTEGER NOT NULL REFERENCES repos (id),
            key TEXT NOT NULL,
            UNIQUE (repo, key)
          );
        `)
        // Why a finding was dismissed (#71). Dismissals recorded before kinds keep a null kind and read as unknown.
        if (version < DISMISSAL_KINDS_SCHEMA_VERSION) {
          db.exec("ALTER TABLE finding_status ADD COLUMN dismissal_kind TEXT CHECK (dismissal_kind IN ('contradicted', 'decided', 'not-worth-it'))")
        }
        // What a waiting run waits for, in words, and since when (#153). Runs already waiting keep null: their wait reads as unknown.
        if (version < WAITING_REASON_SCHEMA_VERSION) db.exec(`
          ALTER TABLE runs ADD COLUMN waiting_reason TEXT;
          ALTER TABLE runs ADD COLUMN waiting_since TEXT;
        `)
        // What plan and audit produced, counted from their outputs when each is done (stage-outputs.ts, #149).
        if (version < STAGE_OUTPUTS_SCHEMA_VERSION) db.exec(`
          CREATE TABLE IF NOT EXISTS stage_outputs (
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            stage TEXT NOT NULL,
            outputs_json TEXT NOT NULL,
            recorded_at TEXT NOT NULL,
            PRIMARY KEY (run, stage)
          );
        `)
        // Where a run's wall time goes: setup, each stage attempt, script work, the checks and headless sessions (timings.ts, #152).
        // Runs from before keep none, and read as unmeasured.
        if (version < RUN_TIMINGS_SCHEMA_VERSION) db.exec(`
          CREATE TABLE IF NOT EXISTS run_timings (
            id INTEGER PRIMARY KEY,
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            name TEXT NOT NULL,
            stage TEXT,
            attempt TEXT,
            started_at TEXT NOT NULL,
            ended_at TEXT,
            outcome TEXT
          );
          CREATE INDEX IF NOT EXISTS run_timings_run ON run_timings (run, name);
        `)
        // What a person did to a run after its report, and where it came from: the TUI, the CLI or an agent (actions.ts, #158).
        // Runs from before have none. Posting and filing an issue (#158) record here too.
        if (version < RUN_ACTIONS_SCHEMA_VERSION) db.exec(`
          CREATE TABLE IF NOT EXISTS run_actions (
            id INTEGER PRIMARY KEY,
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            kind TEXT NOT NULL CHECK (kind IN ('file', 'dismiss', 'reopen', 'manual', 'post', 'issue')),
            subject TEXT,
            detail TEXT NOT NULL,
            origin TEXT NOT NULL CHECK (origin IN ('tui', 'cli', 'agent')),
            host TEXT CHECK (host IN ('claude', 'codex')),
            session TEXT,
            at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS run_actions_run ON run_actions (run, kind);
        `)
        // When a person allowed reviews ReviewKit runs to run this repository's PR code (#185). Repos from before have none: the next driven review asks.
        // Test fixtures downgrade a current database by its version alone, so the column may be there already.
        if (version < PR_CODE_CONSENT_SCHEMA_VERSION && !db.prepare("SELECT 1 FROM pragma_table_info('repos') WHERE name = 'pr_code_acknowledged_at'").get()) {
          db.exec('ALTER TABLE repos ADD COLUMN pr_code_acknowledged_at TEXT')
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
      })
    }
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

/** The repo row for this key, created on first use. */
export function ensureRepo(db: Db, key: string): number {
  const find = () => (db.prepare('SELECT id FROM repos WHERE key = ?').get(key) as { id: number } | undefined)?.id
  const found = find()
  if (found !== undefined) return found
  db.prepare('INSERT INTO repos (key, created_at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING').run(key, now())
  return find()!
}

/**
 * Whether a person allowed reviews ReviewKit runs (`run drive`) to run this
 * repository's PR code: its install scripts and tests, on their machine, outside
 * any sandbox (#185). Asked once per repository; state, not a setting.
 */
export function prCodeAcknowledged(db: Db, repo: number): boolean {
  return (db.prepare('SELECT pr_code_acknowledged_at AS at FROM repos WHERE id = ?').get(repo) as { at: string | null } | undefined)?.at != null
}

/** Record that a person allowed it (prCodeAcknowledged). Only a yes is recorded: a no asks again next time. */
export function acknowledgePrCode(db: Db, repo: number): void {
  db.prepare('UPDATE repos SET pr_code_acknowledged_at = COALESCE(pr_code_acknowledged_at, ?) WHERE id = ?').run(now(), repo)
}

/**
 * The number a target's runs are keyed by: the PR number for a PR, else a
 * negative per-repo number, created on first use when `create` is set.
 */
export function targetNumber(db: Db, repo: number, key: string, create = false): number | undefined {
  const pr = prOf(key)
  if (pr !== undefined) return pr
  const find = () => (db.prepare('SELECT id FROM targets WHERE repo = ? AND key = ?').get(repo, key) as { id: number } | undefined)?.id
  let id = find()
  if (id === undefined && create) {
    db.prepare('INSERT INTO targets (repo, key) VALUES (?, ?) ON CONFLICT (repo, key) DO NOTHING').run(repo, key)
    id = find()
  }
  return id === undefined ? undefined : -id
}

/** The key of the target a run number belongs to. */
export function targetKeyOf(db: Db, repo: number, pr: number): string | undefined {
  if (pr > 0) return prKey(pr)
  return (db.prepare('SELECT key FROM targets WHERE repo = ? AND id = ?').get(repo, -pr) as { key: string } | undefined)?.key
}

/** Open the user's database for the repository at `root`, with its repo row. Every command opens it this way. */
export function openRepoDb(root: string): { db: Db; repo: number } {
  const key = repoKey(root)
  const db = openDb(dbPath())
  try {
    return { db, repo: ensureRepo(db, key) }
  } catch (error) {
    db.close()
    throw error
  }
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

/**
 * A statement's rows typed as the caller's row shape. node:sqlite returns plain
 * records; the SQL decides their columns, so this is the one place that says so.
 */
export const allRows = <T>(statement: StatementSync, ...params: SQLInputValue[]): T[] => statement.all(...params) as unknown as T[]

const openTransactions = new WeakMap<Db, number>()

/**
 * Run `fn` holding the write lock, so a check and the write it guards can't
 * interleave with another session. A nested call joins the outer transaction:
 * the outer one already holds the lock, and commits or rolls back everything.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  const depth = openTransactions.get(db) ?? 0
  if (depth) {
    openTransactions.set(db, depth + 1)
    try { return fn() } finally { openTransactions.set(db, depth) }
  }
  db.exec('BEGIN IMMEDIATE')
  openTransactions.set(db, 1)
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  } finally {
    openTransactions.delete(db)
  }
}

/**
 * Add each item in one transaction, in order. A refused item rolls the whole
 * batch back, and in a batch its message names its position: recording nothing
 * keeps a corrected retry simple, since adding an identical item again returns it.
 */
export function addAll<T, R>(db: Db, items: T[], batch: boolean, add: (item: T) => R): R[] {
  return transaction(db, () => items.map((item, i) => {
    try {
      return add(item)
    } catch (error) {
      if (batch && error instanceof Refused) throw new Refused(`item ${i + 1} of ${items.length}: ${error.message}`)
      throw error
    }
  }))
}

export const now = () => new Date().toISOString()
