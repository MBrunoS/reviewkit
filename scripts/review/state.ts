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
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { countsAsReview, levelTraits, profileOf, reviewHistorySql, type RecordedPurpose } from './profiles'
import { reviewProblems, type Review } from './check-review'
import { loadConfig, mergeConfig, type ReviewConfig } from './config'
import { isStoredLevel, type UsageSample } from './depth'
import type { ReviewEstimate, StageSample } from './estimate'
import type { Coverage, Escalation, RouteRecord } from './lite-misses'
import { dbPath, repoKey } from './repo'
import type { Scope } from './scope'
import type { Host, UserSettings } from './settings'
import type { FastApprovalInput } from './fast-approval'
import type { UsageCollection } from './usage'
import { enabledLenses } from './ultra-lenses'
import { describeTarget, prKey, prOf } from './target'
import {
  AFTER,
  isOptInStage,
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
export const SCHEMA_VERSION = WAITING_REASON_SCHEMA_VERSION

/** Stored run settings. Use {@link publicRunConfig} when serializing settings for output. */
export interface RunConfig {
  schema: 1
  version: string
  host: Host | null
  diffBytes: number
  /** Private project settings, including runner commands and path regexes. Absent on older runs. */
  project?: ReviewConfig
  subagents: boolean
  /** Whether explain ran inline by the level's layout. Absent for runs started before #86's layouts. */
  explainInline?: boolean
  stages: Pick<UserSettings['stages'], 'nearby' | 'execute' | 'handoff' | 'revertCheck' | 'verifyFindings'> & Partial<UserSettings['stages']>
  models: Record<Host, Omit<UserSettings['models'][Host], 'verifyUltra'> & { verifyUltra?: string }>
  /** Absent for runs started before budgets. */
  budget?: RunBudget
  /**
   * What the run left out of its diffs: the project's `exclude` and this run's
   * `--exclude` globs, and the changed files they matched. Absent for runs
   * started before exclusions.
   */
  exclude?: RunExclusions
  /** How the level was chosen (#97). Absent for runs started before routing was recorded. */
  routing?: RouteRecord
  /** Pinned signals for opt-in, automatically routed Lite PRs. */
  fastApproval?: FastApprovalInput
  /** A Lite run's covered head lines (#97). Absent on other levels and older Lite runs. */
  coverage?: Coverage
  /** The Lite run this full, deeper run followed (#97). Absent when it followed none. */
  escalates?: Escalation
  /** The run's purpose by name (profiles.ts), such as `testing` for a QA run (#59). Absent for a code review. */
  purpose?: RecordedPurpose | (string & {})
  /** `run start --post`: the reviewer asked to post the review, so once delivered it waits for closeout instead of finishing (#153). */
  post?: true
}

export function projectConfigOf(run: Pick<Run, 'root' | 'config'>): ReviewConfig {
  return run.config?.project ? mergeConfig(run.config.project) : loadConfig(run.root)
}

/** The settings safe to include in statistics and comparisons. */
export function publicRunConfig(config: RunConfig | null | undefined): Omit<RunConfig, 'project'> | null {
  if (!config) return null
  const { project: _project, ...settings } = config
  return settings
}

export interface RunExclusions {
  patterns: string[]
  files: string[]
}

/** A run's budget as settled at start: the token budget for its level, its investigation limits and headless policy. */
export interface RunBudget {
  tokens: number | null
  limits: UserSettings['budget']['limits']
  headless: UserSettings['budget']['headless']
}

/** The finished review and the inputs the current renderer uses to rebuild its Markdown. */
export interface RenderableReview {
  review: Review
  title: string
  prose: import('./report').Prose
  stageNotes: string[]
  scopeUnknown: boolean
  /** "N files excluded from the diffs (…)": absent when the run excluded nothing, or predates exclusions. */
  exclusions?: string
  /** The reviewed head when GitHub doesn't have it, so findings cite it as `path:line`. Absent: link to GitHub. */
  localHead?: string
  /** "## Mechanical changes", rendered from meta.json: absent when run start found no rename (#76). */
  mechanical?: string
  /** Script-assigned reviewer attention, retained after the stage artifacts are trimmed. */
  readingGuide?: import('./reading-guide').ReadingEntry[]
}

export type ReviewRecord = RenderableReview | {
  // Older versions only kept the rendered Markdown and structured review on disk.
  review?: Review
  markdown?: string
}

export function reviewRecordOf(db: Db, key: number): ReviewRecord | undefined {
  const row = db.prepare('SELECT record FROM review_records WHERE run = ?').get(key) as { record: string } | undefined
  return row && JSON.parse(row.record) as ReviewRecord
}

export function saveReviewRecord(db: Db, key: number, record: ReviewRecord): void {
  db.prepare('INSERT INTO review_records (run, record) VALUES (?, ?) ON CONFLICT (run) DO UPDATE SET record = excluded.record')
    .run(key, JSON.stringify(record))
}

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
        // Stages begun before attempts have none: a new begin binds one, and work --adopt takes over a running one.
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

const now = () => new Date().toISOString()

export type WaitingFor = 'confirmation' | 'reviewer'
/**
 * How a stopped run stopped: abandoned (cancelled, replaced, setup failed, or
 * stale: left waiting or idle past the cutoff, or its PR closed or moved on,
 * #153) or interrupted (failed, interrupted).
 */
export type Disposition = 'cancelled' | 'replaced' | 'setup failed' | 'stale' | 'failed' | 'interrupted'
export type AbandonDisposition = 'cancelled' | 'replaced' | 'setup failed' | 'stale'

export interface Run {
  /** Internal: what stages, files, findings and usage reference. */
  key: number
  repo: number
  /** `<pr>-<seq>`, or `<target>-<seq>` for a target other than a PR: what people type, unique within its repo. */
  id: string
  /** The PR number. Negative for a target other than a PR: a per-repo number from `targets`, never a GitHub PR. */
  pr: number
  /** The target key (target.ts): `pr-<N>`, `commit-<sha12>`, `range-<sha12>-<sha12>` or `uncommitted-<sha12>`. */
  target: string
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
  coordinatorSession?: string
  waitingFor?: WaitingFor
  /** What the run waits for, in a few words ("2 issue drafts"). Absent for a wait recorded without one, or before #153. */
  waitingReason?: string
  /** When the wait began. Absent for a wait recorded before #153. */
  waitingSince?: string
  disposition?: Disposition
  dispositionAt?: string
  dispositionDetail?: string
  replacedBy?: string
  previous: string | null
  /** Null means no stated scope. Undefined means the run predates scope checks. */
  scope?: Scope | null
  config?: RunConfig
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
  target?: string | null
  seq: number
  root: string
  base: string
  merge_base: string
  head: string
  level: string
  incremental: number
  mode: Run['mode']
  headless_lease_until: number | null
  coordinator_session: string | null
  waiting_for: WaitingFor | null
  waiting_reason?: string | null
  waiting_since?: string | null
  disposition: Disposition | null
  disposition_at: string | null
  disposition_detail: string | null
  replaced_by: string | null
  previous: string | null
  scope_json: string | null
  config_json?: string | null
  state: RunState
  created_at: string
  setup_pid: number | null
  setup_scope: string | null
  finished_at: string | null
}

const toRun = (r: RunRow): Run => ({
  key: r.key,
  repo: r.repo,
  id: r.id,
  pr: r.pr,
  target: r.target ?? prKey(r.pr),
  seq: r.seq,
  root: r.root,
  base: r.base,
  mergeBase: r.merge_base,
  head: r.head,
  level: r.level,
  incremental: r.incremental === 1,
  mode: r.mode,
  ...(r.headless_lease_until === null ? {} : { headlessLeaseUntil: r.headless_lease_until }),
  coordinatorSession: r.coordinator_session ?? undefined,
  waitingFor: r.waiting_for ?? undefined,
  ...(r.waiting_for && r.waiting_reason ? { waitingReason: r.waiting_reason } : {}),
  ...(r.waiting_for && r.waiting_since ? { waitingSince: r.waiting_since } : {}),
  disposition: r.disposition ?? undefined,
  dispositionAt: r.disposition_at ?? undefined,
  dispositionDetail: r.disposition_detail ?? undefined,
  replacedBy: r.replaced_by ?? undefined,
  previous: r.previous,
  ...(r.scope_json === null ? {} : { scope: JSON.parse(r.scope_json) as Scope | null }),
  ...(r.config_json ? { config: JSON.parse(r.config_json) as RunConfig } : {}),
  state: r.state,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
  workspace: workspaceOf(r.target ?? prKey(r.pr), r.seq),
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
  return allRows<RunRow>(db.prepare('SELECT * FROM runs WHERE repo = ? AND pr = ? ORDER BY seq DESC'), repo, pr).map(toRun)
}

export function stagesOf(db: Db, run: number): (StageRow & { startedAt: string | null; endedAt: string | null; model: string | null; attempt: string | null; claimedBy: string | null; attemptBound: boolean; inlineReason: string | null })[] {
  const rows = allRows<{
    stage: Stage
    state: StageState
    reason: string | null
    started_at: string | null
    ended_at: string | null
    model: string | null
    attempt: string | null
    claimed_by: string | null
    attempt_bound: number | null
    inline_reason: string | null
  }>(db.prepare('SELECT stage, state, reason, started_at, ended_at, model, attempt, claimed_by, attempt_bound, inline_reason FROM stages WHERE run = ?'), run)
  return STAGES.filter((stage) => !isOptInStage(stage) || rows.some((row) => row.stage === stage)).map((stage) => {
    const r = rows.find((row) => row.stage === stage)
    return {
      stage, state: r?.state ?? 'pending', reason: r?.reason ?? null,
      startedAt: r?.started_at ?? null, endedAt: r?.ended_at ?? null, model: r?.model ?? null,
      attempt: r?.attempt ?? null, claimedBy: r?.claimed_by ?? null, attemptBound: r?.attempt_bound === 1,
      inlineReason: r?.inline_reason ?? null,
    }
  })
}

export function reportDone(db: Db, key: number): boolean {
  return db.prepare("SELECT 1 FROM stages WHERE run = ? AND stage = 'report' AND state = 'done'").get(key) !== undefined
}

/** When the run's report was done: when the review was delivered (#153). Undefined before. */
export function reportDoneAt(db: Db, key: number): string | undefined {
  return (db.prepare("SELECT ended_at FROM stages WHERE run = ? AND stage = 'report' AND state = 'done'").get(key) as { ended_at: string | null } | undefined)?.ended_at ?? undefined
}

/** The newest moment anything happened to a run: its start, a wait or a resume, or a stage beginning or ending (#153). */
export function lastActivityAt(db: Db, key: number): string {
  return (db.prepare(`SELECT MAX(t) AS at FROM (
      SELECT created_at AS t FROM runs WHERE key = ?
      UNION ALL SELECT waiting_since FROM runs WHERE key = ?
      UNION ALL SELECT started_at FROM stages WHERE run = ?
      UNION ALL SELECT ended_at FROM stages WHERE run = ?)`).get(key, key, key, key) as { at: string }).at
}

export interface StartRun {
  coordinatorSession?: string
  waitingFor?: WaitingFor
  repo: number
  pr: number
  /** The target key when it isn't a PR; `pr` is then its number from `targetNumber`. */
  target?: string
  root: string
  base: string
  mergeBase: string
  head: string
  level: string
  incremental: boolean
  mode?: Run['mode']
  previous: string | null
  scope?: Scope | null
  config?: RunConfig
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
     WHERE r.repo = ? AND r.pr = ? AND r.head = ? AND r.state IN ('active', 'finished') AND ${reviewHistorySql('r')}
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

export function renewHeadlessLease(db: Db, run: number, session?: string): boolean {
  const at = Date.now()
  return db.prepare(
    "UPDATE runs SET headless_lease_until = ? WHERE key = ? AND state = 'active' AND headless_lease_until > ? AND coordinator_session IS ?",
  ).run(at + HEADLESS_LEASE_MS, run, at, session ?? null).changes === 1
}

export function publishHeadlessReview<T>(db: Db, key: number, validate: (run: Run) => T, session?: string): T {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.headlessLeaseUntil <= Date.now() || run.coordinatorSession !== session) {
      throw new Refused(`run ${run?.id ?? key} lost its headless claim`)
    }
    const output = validate(run)
    completeReview(db, run)
    db.prepare("UPDATE runs SET headless_lease_until = NULL, coordinator_session = NULL, waiting_for = 'reviewer', waiting_reason = ?, waiting_since = ? WHERE key = ?")
      .run(HEADLESS_DRAFT_WAIT, now(), key)
    return output
  })
}

export function releaseHeadlessClaim(db: Db, key: number, session: string | undefined, reason: 'failed' | 'interrupted', detail: string, invalidReport = false): void {
  transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil === undefined || run.coordinatorSession !== session) return
    const expired = leaseExpired(run)
    interruptRun(db, key, expired ? 'interrupted' : reason, expired ? 'Headless coordinator lease expired' : detail)
    if (invalidReport) {
      db.prepare("UPDATE stages SET state = 'failed', reason = ?, ended_at = ? WHERE run = ? AND stage = 'report' AND state = 'done'")
        .run(detail, now(), key)
    }
  })
}

/** Claim a pinned, unpublished run after the operator confirms its previous worker stopped. */
export function resumeHeadlessRun(db: Db, repo: number, id: string, session: string): Run {
  return transaction(db, () => {
    const run = getRun(db, repo, id)
    if (!run || run.mode !== 'headless' || (run.state !== 'interrupted' && !(run.state === 'active' && leaseExpired(run)))) {
      throw new Refused(`run ${id} has no interrupted headless attempt to resume`)
    }
    if (prCleanupInProgress(db, repo, run.pr)) throw new Refused(`PR #${run.pr} is being cleaned up; retry after cleanup`)
    const preparing = preparingRun(db, repo, run.pr, run)
    if (preparing) throw new Refused(`run ${preparing.id} is preparing a workspace for this head; retry after setup`)
    if (reviewOfHead(db, repo, run.pr, run.head)) throw new Refused(`PR #${run.pr} already has an active or completed review of this head`)
    if (run.state === 'active') interruptRun(db, run.key, 'interrupted', 'Headless coordinator lease expired')
    db.prepare(`UPDATE runs SET state = 'active', headless_lease_until = ?, coordinator_session = ?,
      disposition = NULL, disposition_at = NULL, disposition_detail = NULL WHERE key = ?`)
      .run(Date.now() + HEADLESS_LEASE_MS, session, run.key)
    return runByKey(db, run.key)!
  })
}

/** Record matching open heads before launching agents. Concurrent watchers share the run lock. Only this repo's queue. */
export function enqueueReviews(db: Db, repo: number, open: QueuedReview[], selected: QueuedReview[]): QueuedReview[] {
  return transaction(db, () => {
    const openHeads = new Map(open.map(({ pr, head }) => [pr, head]))
    const selectedPrs = new Set(selected.map(({ pr }) => pr))
    const enqueue = db.prepare('INSERT OR IGNORE INTO review_queue (repo, pr, head) VALUES (?, ?, ?)')
    const remove = db.prepare('DELETE FROM review_queue WHERE repo = ? AND pr = ? AND head = ? AND completed = 0')
    for (const { pr, head } of selected) enqueue.run(repo, pr, head)
    const pending = allRows<QueuedReview>(db.prepare('SELECT pr, head FROM review_queue WHERE repo = ? AND completed = 0 ORDER BY rowid'), repo)
    return pending.filter(({ pr, head }) => {
      if (openHeads.get(pr) === head) return selectedPrs.has(pr)
      remove.run(repo, pr, head)
      return false
    })
  })
}

const SETUP_TIMEOUT_MS = 120_000

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

// A PID is meaningful only within the same kernel boot and PID namespace.
function localPidScope(): string | null {
  try {
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    const namespace = readlinkSync('/proc/self/ns/pid')
    return `${boot}/${namespace}`
  } catch { return null }
}

const setupExpired = ({ createdAt }: Pick<Run, 'createdAt'>) => Date.now() - Date.parse(createdAt) >= SETUP_TIMEOUT_MS

/** Called under the write lock. A foreign installer can only be reclaimed after its deadline. */
function preparingRun(db: Db, repo: number, pr: number, scope?: { head: string; base?: string; mode?: Run['mode'] }): Run | undefined {
  const rows = allRows<RunRow>(db.prepare("SELECT * FROM runs WHERE repo = ? AND pr = ? AND state = 'preparing' ORDER BY seq"), repo, pr)
  const local = rows.length ? localPidScope() : null
  for (const row of rows) {
    if (scope && (row.head !== scope.head ||
        (row.base !== scope.base && row.mode !== 'headless' && scope.mode !== 'headless'))) continue
    const pending = toRun(row)
    const dead = local !== null && row.setup_scope === local && row.setup_pid !== null && !processAlive(row.setup_pid)
    if (!setupExpired(pending) && !dead) return pending
    abandonRun(db, row.key, 'setup failed', dead ? 'Workspace installer stopped' : 'Workspace reservation expired')
  }
}

/** Commit the run id before installing files, then activate the completed workspace. */
export function startRun(
  db: Db, start: StartRun, opts: { replace?: boolean; replaceRun?: string; install?: (run: Run) => void } = {},
): StartResult {
  const { repo, pr } = start
  const target = start.target ?? prKey(pr)
  const reservation = transaction(db, () => {
    if (prCleanupInProgress(db, repo, pr)) throw new Refused(`${describeTarget(target)} is being cleaned up; retry run start`)
    const preparing = preparingRun(db, repo, pr, start)
    if (preparing) return { active: preparing }
    const expired = allRows<{ key: number }>(db.prepare(
      "SELECT key FROM runs WHERE repo = ? AND pr = ? AND head = ? AND state = 'active' AND headless_lease_until <= ?",
    ), repo, start.pr, start.head, Date.now())
    for (const { key } of expired) interruptRun(db, key, 'interrupted', 'Headless coordinator lease expired')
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
    const selected = opts.replaceRun === undefined ? undefined : getRun(db, repo, opts.replaceRun)
    if (opts.replaceRun !== undefined && (!selected || selected.pr !== start.pr ||
        selected.replacedBy || (selected.state !== 'active' && selected.disposition !== 'cancelled'))) {
      throw new Refused(`run ${opts.replaceRun} is not an active or cancelled replacement target for ${describeTarget(target)}`)
    }
    if (active && (selected ? active.key !== selected.key : !opts.replace)) return { active: toRun(active) }
    const replacement = selected ?? (active && toRun(active))
    if (replacement?.state === 'active' && (replacement.headlessLeaseUntil !== undefined ||
        (replacement.coordinatorSession !== undefined && replacement.coordinatorSession !== start.coordinatorSession))) {
      return { active: replacement }
    }
    if (start.incremental && start.previous && !db.prepare('SELECT 1 FROM runs WHERE repo = ? AND id = ?').get(repo, start.previous)) {
      throw new Refused(`baseline run ${start.previous} was removed while preparing this review; retry run start`)
    }
    // An abandoned worker may still be unwinding after cleanup. Never reuse its run id.
    const { seq } = db.prepare(
      'INSERT INTO run_sequences (repo, pr, seq) VALUES (?, ?, 1) ON CONFLICT (repo, pr) DO UPDATE SET seq = seq + 1 RETURNING seq',
    ).get(repo, start.pr) as { seq: number }
    const id = runId(target, seq)
    // Reserve the run id without taking the active slot until installation succeeds.
    const createdAt = new Date(Date.now()).toISOString()
    const { key } = db.prepare(
      "INSERT INTO runs (repo, id, pr, target, seq, root, base, merge_base, head, level, incremental, previous, state, created_at, scope_json, mode, config_json, coordinator_session, waiting_for, waiting_reason, waiting_since, setup_pid, setup_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING key",
    ).get(repo, id, start.pr, start.target ?? null, seq, start.root, start.base, start.mergeBase, start.head, start.level, start.incremental ? 1 : 0, start.previous, createdAt,
      start.scope === undefined ? null : JSON.stringify(start.scope), start.mode ?? 'interactive',
      start.config ? JSON.stringify(start.config) : null, start.coordinatorSession ?? null, start.waitingFor ?? null,
      start.waitingFor ? WAIT_REASONS[start.waitingFor] ?? null : null, start.waitingFor ? createdAt : null, process.pid, localPidScope()) as { key: number }
    if (profileOf(start).additions && start.config?.stages.secondExplain && !start.skip['second-explain']) {
      db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, 'second-explain', 'pending')").run(key)
    }
    if (enabledLenses(start).length && !start.skip.lenses) {
      db.prepare("INSERT INTO stages (run, stage, state) VALUES (?, 'lenses', 'pending')").run(key)
    }
    for (const [stage, reason] of Object.entries(start.skip)) {
      db.prepare("INSERT INTO stages (run, stage, state, reason, ended_at) VALUES (?, ?, 'skipped', ?, ?)").run(key, stage, reason ?? null, now())
    }
    return { reserved: runByKey(db, key)!, replacement, replacementStages: replacement && stagesOf(db, replacement.key) }
  })
  if (!('reserved' in reservation)) return reservation

  const { reserved, replacement, replacementStages } = reservation
  try {
    opts.install?.(reserved)
    return transaction(db, () => {
      const pending = runByKey(db, reserved.key)
      if (pending?.disposition === 'cancelled') throw new Refused(`run ${reserved.id} was cancelled during workspace setup`)
      if (pending?.state !== 'preparing' || setupExpired(pending) || prCleanupInProgress(db, repo, pr)) {
        throw new Refused(`workspace reservation for run ${reserved.id} was lost; retry run start`)
      }
      if (replacement) {
        const current = runByKey(db, replacement.key)
        if (!current || current.state !== replacement.state || current.coordinatorSession !== replacement.coordinatorSession ||
            current.waitingFor !== replacement.waitingFor || current.replacedBy !== replacement.replacedBy ||
            !isDeepStrictEqual(stagesOf(db, current.key), replacementStages)) {
          throw new Refused(`replacement target ${replacement.id} changed during setup; check status and retry`)
        }
        if (current.state === 'active') abandonRun(db, current.key, 'replaced')
        db.prepare('UPDATE runs SET replaced_by = ? WHERE key = ?').run(reserved.id, current.key)
      }
      db.prepare("UPDATE runs SET state = 'active', setup_pid = NULL, setup_scope = NULL, headless_lease_until = ? WHERE key = ?")
        .run(start.mode === 'headless' ? Date.now() + HEADLESS_LEASE_MS : null, reserved.key)
      return { started: runByKey(db, reserved.key)! }
    })
  } catch (error) {
    try {
      abandonRun(db, reserved.key, 'setup failed', (error as Error).message)
    } catch (cleanupError) {
      console.warn(`reviewkit: could not record setup failure for run ${reserved.id}: ${(cleanupError as Error).message}`)
    }
    throw error
  }
}

export function abandonRun(db: Db, run: number, disposition: AbandonDisposition, detail?: string): void {
  transaction(db, () => {
    const at = now()
    const updated = db.prepare(`UPDATE runs SET state = 'abandoned', finished_at = ?, disposition = ?, disposition_at = ?,
      disposition_detail = ?, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL, setup_pid = NULL, setup_scope = NULL WHERE key = ? AND state IN ('active', 'interrupted', 'preparing')`)
      .run(at, disposition, at, detail ?? null, run)
    if (updated.changes) interruptStages(db, run, `Run ${disposition}`, at)
  })
}

/** Fail the run's running stages, saying why: their workers are gone. */
export function interruptStages(db: Db, key: number, detail: string, at = now()): void {
  db.prepare("UPDATE stages SET state = 'failed', reason = ?, ended_at = ? WHERE run = ? AND state = 'running'").run(detail, at, key)
}

function interruptRun(db: Db, key: number, disposition: 'failed' | 'interrupted', detail: string): void {
  const at = now()
  interruptStages(db, key, detail, at)
  db.prepare("UPDATE runs SET state = 'interrupted', disposition = ?, disposition_at = ?, disposition_detail = ? WHERE key = ?")
    .run(disposition, at, detail, key)
}

export class Refused extends Error {}

/** What a wait the CLI starts on its own waits for, in words (#153). A reviewer wait the skill marks names no reason: it asks in the session. */
const WAIT_REASONS: Partial<Record<WaitingFor, string>> = { confirmation: 'confirm the estimate' }
/** A published headless draft's wait: finish needs the reviewer's results and identity. */
export const HEADLESS_DRAFT_WAIT = 'the headless draft needs your results'

export const leaseExpired = (run: Pick<Run, 'headlessLeaseUntil'>) => run.headlessLeaseUntil !== undefined && run.headlessLeaseUntil <= Date.now()

/** Published headless drafts can show finish as ready after the coordinator is released. A level that always confirms waits for that confirmation too. */
export function coordinatorWait(run: Run): Run['waitingFor'] {
  if (run.coordinatorSession || (profileOf(run).alwaysConfirms && run.waitingFor === 'confirmation')) return run.waitingFor
}

export function assertCoordinator(run: Run, session?: string): void {
  if (run.coordinatorSession !== undefined && run.coordinatorSession !== session) throw new Refused('another coordinator owns this run')
  if (leaseExpired(run)) throw new Refused('the headless claim expired; resume the interrupted run or start a new review')
  const waiting = coordinatorWait(run)
  if (waiting) throw new Refused(`run ${run.id} is waiting for ${waiting}; resume it first`)
}

export function cancelRun(db: Db, key: number): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state === 'abandoned' && run.disposition === 'cancelled') return run
    if (!run || (run.state !== 'active' && run.state !== 'interrupted' && run.state !== 'preparing')) throw new Refused('only an active, preparing or interrupted run can be cancelled')
    abandonRun(db, key, 'cancelled')
    return runByKey(db, key)!
  })
}

function hasRunningStage(db: Db, key: number): boolean {
  return db.prepare("SELECT 1 FROM stages WHERE run = ? AND state = 'running' LIMIT 1").get(key) !== undefined
}

export function waitForReviewer(db: Db, key: number, session: string, waitingFor: WaitingFor, why?: string): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil !== undefined ||
        (run.coordinatorSession !== undefined && run.coordinatorSession !== session)) {
      throw new Refused('only the current interactive coordinator can mark this run waiting')
    }
    if (run.coordinatorSession === undefined && hasRunningStage(db, key)) {
      throw new Refused(`run ${run.id} has running work; after confirming the workers stopped, use run resume ${run.id} --recover unowned`)
    }
    // Marked again for the same thing, the wait keeps its reason and start.
    const again = run.waitingFor === waitingFor
    db.prepare('UPDATE runs SET waiting_for = ?, waiting_reason = ?, waiting_since = ?, coordinator_session = ? WHERE key = ?')
      .run(waitingFor, why ?? (again ? run.waitingReason ?? null : WAIT_REASONS[waitingFor] ?? null), again ? run.waitingSince ?? now() : now(), session, key)
    return runByKey(db, key)!
  })
}

/**
 * Let `run finish` close a run out from the command line: no owner, no
 * reviewer wait, so the finish steps that follow run unowned. Only inside the
 * transaction that finishes the run, after its checks: finishing clears both
 * anyway, and a refusal rolls this back with the rest.
 */
export function releaseForCloseout(db: Db, key: number): void {
  db.prepare('UPDATE runs SET coordinator_session = NULL, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ?').run(key)
}

/**
 * Mark a delivered run waiting for the reviewer, with what it waits for
 * (#153): its closeout needs a person. Keeps its coordinator, so that
 * session resumes it with `run resume`. Changes nothing, and returns
 * undefined, unless the run is still active, interactive and unleased, with
 * no running stage. Keeps the time an earlier reviewer wait began.
 */
export function markDeliveredWaiting(db: Db, key: number, reason: string): Run | undefined {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.mode !== 'interactive' || run.headlessLeaseUntil !== undefined || hasRunningStage(db, key)) return undefined
    if (run.waitingFor === 'confirmation') return undefined
    db.prepare("UPDATE runs SET waiting_for = 'reviewer', waiting_reason = ?, waiting_since = COALESCE(CASE WHEN waiting_for = 'reviewer' THEN waiting_since END, ?) WHERE key = ?")
      .run(reason, now(), key)
    return runByKey(db, key)!
  })
}

export function resumeRun(db: Db, key: number, session: string, recover?: string): Run {
  return transaction(db, () => {
    const run = runByKey(db, key)
    if (run?.state !== 'active' || run.headlessLeaseUntil !== undefined) throw new Refused('only an active interactive run or published headless draft can be resumed here')
    const previous = run.coordinatorSession ?? 'unowned'
    if (recover !== undefined && (recover !== previous || recover === session)) {
      throw new Refused('the expected previous coordinator does not match; check status before recovering')
    }
    const takingOver = run.coordinatorSession !== session
    if (takingOver && recover === undefined && (run.coordinatorSession || hasRunningStage(db, key))) {
      throw new Refused(`run ${run.id} belongs to ${previous}; confirm the previous coordinator and its workers stopped, then pass --recover ${previous}`)
    }
    if (takingOver && recover !== undefined) interruptStages(db, key, 'Coordinator ownership interrupted', now())
    // waiting_since keeps when it was resumed: the sweep reads it as activity, so it leaves the session its run (#153).
    db.prepare(`UPDATE runs SET coordinator_session = ?, waiting_for = NULL, waiting_reason = NULL, waiting_since = ?,
      disposition = NULL, disposition_at = NULL, disposition_detail = NULL WHERE key = ?`).run(session, now(), key)
    return runByKey(db, key)!
  })
}

export interface StepOptions {
  beforeDone?: (run: Run) => void
  model?: string
  /** For done: why a stage its spec routed to a subagent ran inline. Any other step clears it. */
  inlineReason?: string
  session?: string
  /** For begin, the attempt id to bind (else a fresh one). For done and fail, the attempt that must be current. */
  attempt?: string
  /** For begin, the attempt whose submission claimed this stage, so a repeated submission returns the same claim. */
  claimedBy?: string
  /** For begin: done and fail must then name the attempt. Set by `work`, whose callers always hold it. */
  bound?: boolean
}

/**
 * Why a step isn't allowed, in the order the caller should hear it: the run
 * and its owner, the stage's state, then the attempt. Read-only: callers run
 * it before slower checks, and stageStep runs it again under the write lock.
 */
export function checkStep(db: Db, key: number, action: StageAction, stage: Stage, { session, attempt }: Pick<StepOptions, 'session' | 'attempt'> = {}): { run: Run; stages: ReturnType<typeof stagesOf> } {
  const run = runByKey(db, key)
  if (!run) throw new Refused("the run was removed while this step ran. `reviewkit status <pr>` lists a PR's runs")
  if (run.state === 'active') {
    assertCoordinator(run, session)
    if (run.headlessLeaseUntil !== undefined && stage === 'finish') throw new Refused('wait for the headless launcher to validate Phase A')
  }
  if (run.state === 'abandoned' && run.disposition) throw new Refused(`this run was ${run.disposition}`)
  const stages = stagesOf(db, key)
  const why = refusal(run.state, stages, action, stage)
  if (why) throw new Refused(why)
  const current = stages.find((s) => s.stage === stage)
  if (!current) throw new Refused(`${stage} is not configured for this run`)
  if (attempt === undefined && (action === 'done' || action === 'fail') && current.attemptBound) {
    throw new Refused(`${stage} was claimed with work as attempt ${current.attempt}; pass --attempt to ${action === 'done' ? 'submit' : 'fail'} it, so a stale worker can't settle a later attempt`)
  }
  if (attempt !== undefined && (action === 'done' || action === 'fail') && current.attempt !== attempt) {
    throw new Refused(current.attempt === null
      ? `${stage} is running without a recorded attempt (begun before attempts were recorded); once its worker has stopped, take it over with \`work ${run.id} --host <host> --stage ${stage} --adopt\``
      : `attempt ${attempt} is no longer ${stage}'s current attempt (${current.attempt}): another claim took the stage over. Stop this work and leave the stage's output to the current attempt`)
  }
  return { run, stages }
}

/**
 * Apply one stage step. Throws `Refused` with the reason when the step isn't
 * allowed (see runs.ts). Finishing the `finish` stage finishes the run.
 *
 * `begin` binds an attempt id to the stage (the caller's, or a fresh one).
 * `done` and `fail` given an `attempt` refuse unless it is the running stage's
 * current attempt, so a stale worker or an earlier claim can't settle a later one.
 */
export function stageStep(
  db: Db, key: number, action: StageAction, stage: Stage, reason?: string,
  { beforeDone, model, session, attempt, claimedBy, bound, inlineReason }: StepOptions = {},
): Run {
  return transaction(db, () => {
    const { run, stages } = checkStep(db, key, action, stage, { session, attempt })
    if (action === 'skip' && stages.find((s) => s.stage === stage)!.state === 'skipped') return run // keeps its first reason
    if (action === 'done') beforeDone?.(run)
    const state = AFTER[action]
    const at = now()
    const begin = action === 'begin'
    db.prepare(
      `INSERT INTO stages (run, stage, state, reason, started_at, ended_at, model, attempt, claimed_by, attempt_bound, inline_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (run, stage) DO UPDATE SET state = excluded.state, reason = excluded.reason,
         started_at = COALESCE(excluded.started_at, started_at), ended_at = excluded.ended_at, model = excluded.model,
         inline_reason = excluded.inline_reason,
         attempt = CASE WHEN ? THEN excluded.attempt ELSE attempt END,
         claimed_by = CASE WHEN ? THEN excluded.claimed_by ELSE claimed_by END,
         attempt_bound = CASE WHEN ? THEN excluded.attempt_bound ELSE attempt_bound END`,
    ).run(key, stage, state, reason ?? (action === 'fail' ? 'Stage failed' : null), begin ? at : null, begin ? null : at,
      action === 'done' ? model ?? null : null, begin ? attempt ?? randomUUID() : null, begin ? claimedBy ?? null : null, begin && bound ? 1 : 0,
      action === 'done' ? inlineReason ?? null : null, begin ? 1 : 0, begin ? 1 : 0, begin ? 1 : 0)
    if (action === 'done' && stage === 'finish') {
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ?, coordinator_session = NULL, waiting_for = NULL, waiting_reason = NULL, waiting_since = NULL WHERE key = ?").run(at, key)
    }
    // Only code-review history leaves a receipt for watch and headless: a QA run's report is no code review of its head.
    if (action === 'done' && stage === 'report' && run.mode === 'interactive' && countsAsReview(run)) completeReview(db, run)
    return runByKey(db, key)!
  })
}

/** Why `stage` can't be adopted: the checks of completing it (owner, headless lease, running). Read-only. */
export function checkAdopt(db: Db, key: number, stage: Stage, session: string | undefined): Run {
  try {
    return checkStep(db, key, 'done', stage, { session }).run
  } catch (error) {
    throw new Refused((error as Error).message.replace(/\. Run `reviewkit stage begin` first$/, '; only a running stage can be adopted'))
  }
}

/**
 * Take over a running stage under a new attempt: one begun before attempts
 * were recorded, by `stage begin`, or by a claim whose reply was lost. Only
 * the run's current coordinator may, and only once the stage's previous
 * worker has stopped: the old attempt can no longer complete it.
 */
export function adoptStage(db: Db, key: number, stage: Stage, session: string | undefined, attempt: string): Run {
  return transaction(db, () => {
    const run = checkAdopt(db, key, stage, session)
    db.prepare('UPDATE stages SET attempt = ?, claimed_by = NULL, attempt_bound = 1 WHERE run = ? AND stage = ?').run(attempt, key, stage)
    return run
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
  return allRows<{ path: string; sha256: string }>(db.prepare('SELECT path, sha256 FROM artifacts WHERE run = ? ORDER BY path'), run)
}

/**
 * The finished run a `--since-last` run builds on: the PR's newest finished
 * run. The caller checks that its merge base still matches and its head is an
 * ancestor of the new head.
 */
export function lastFinished(db: Db, repo: number, pr: number): Run | undefined {
  const row = db.prepare(`SELECT * FROM runs WHERE repo = ? AND pr = ? AND state = 'finished' AND ${reviewHistorySql()} ORDER BY seq DESC LIMIT 1`).get(repo, pr) as RunRow | undefined
  return row && toRun(row)
}

export function usageCollectionOf(db: Db, run: number): UsageCollection | undefined {
  const row = db.prepare('SELECT record FROM usage_collections WHERE run = ?').get(run) as { record: string } | undefined
  const record = row && JSON.parse(row.record) as UsageCollection
  return record?.schema === 1 ? record : undefined
}

export function saveUsageCollection(db: Db, run: number, record: UsageCollection): void {
  db.prepare('INSERT INTO usage_collections (run, record) VALUES (?, ?) ON CONFLICT (run) DO UPDATE SET record = excluded.record')
    .run(run, JSON.stringify(record))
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

/** The cost of past reviews in this repo: one sample per PR, from its newest finished code review that recorded one. `except` leaves a PR out. */
export function usageHistory(db: Db, repo: number, except?: number): UsageSample[] {
  const rows = allRows<{ level: UsageSample['level']; diff_bytes: number; input_tokens: number }>(db.prepare(
    `SELECT u.level, u.diff_bytes, u.input_tokens FROM usage u JOIN runs r ON r.key = u.run
     WHERE r.repo = ? AND r.state = 'finished' AND r.pr IS NOT ? AND u.input_tokens > 0 AND u.diff_bytes >= 0
       AND r.seq = (SELECT MAX(r2.seq) FROM runs r2 JOIN usage u2 ON u2.run = r2.key WHERE r2.repo = r.repo AND r2.pr = r.pr AND r2.state = 'finished' AND ${reviewHistorySql('r2')})`,
  ), repo, except ?? null)
  return rows.map((r) => ({ level: r.level, diffBytes: r.diff_bytes, inputTokens: r.input_tokens }))
}

/**
 * Per-stage history for estimates: for each PR, its newest finished full run
 * and its newest finished incremental run with a usable usage record and a
 * settings snapshot. Records collected before closeout are left out.
 */
export function stageHistory(db: Db, repo: number): StageSample[] {
  const rows = allRows<{ key: number; pr: number; level: string; incremental: number; config_json: string; record: string }>(db.prepare(
    `SELECT r.key, r.pr, r.level, r.incremental, r.config_json, c.record FROM runs r JOIN usage_collections c ON c.run = r.key
     WHERE r.repo = ? AND r.state = 'finished' AND r.config_json IS NOT NULL AND ${reviewHistorySql('r')} ORDER BY r.pr, r.seq DESC`,
  ), repo)
  const seen = new Set<string>()
  const samples: StageSample[] = []
  const done = db.prepare("SELECT stage FROM stages WHERE run = ? AND state = 'done'")
  for (const row of rows) {
    const record = JSON.parse(row.record) as UsageCollection
    const config = JSON.parse(row.config_json) as RunConfig
    const kind = `${row.pr}:${row.incremental}`
    if (seen.has(kind) || record.schema !== 1 || !record.summary?.rows.length || record.phase === 'draft' ||
        !isStoredLevel(row.level) || !Number.isFinite(config.diffBytes)) continue
    seen.add(kind)
    const level = row.level
    samples.push({
      pr: row.pr, level, incremental: row.incremental === 1, diffBytes: config.diffBytes,
      explainInline: config.explainInline ?? (!config.subagents || levelTraits(level).inlineExplainBefore86(config.diffBytes)),
      done: allRows<{ stage: string }>(done, row.key).map(({ stage }) => stage),
      rows: record.summary.rows,
    })
  }
  return samples
}

/** The estimate `run start` made for a run, if it made one. */
export function runEstimateOf(db: Db, run: number): ReviewEstimate | undefined {
  const row = db.prepare('SELECT record FROM run_estimates WHERE run = ?').get(run) as { record: string } | undefined
  const record = row && JSON.parse(row.record) as ReviewEstimate
  return record?.schema === 1 ? record : undefined
}

export function saveRunEstimate(db: Db, run: number, estimate: ReviewEstimate): void {
  db.prepare('INSERT INTO run_estimates (run, record) VALUES (?, ?) ON CONFLICT (run) DO UPDATE SET record = excluded.record')
    .run(run, JSON.stringify(estimate))
}

/** Finished reviews in this repository, newest first. */
export function finishedRuns(db: Db, repo: number): (Run & { findingCount: number })[] {
  const rows = allRows<RunRow & { finding_count: number }>(db.prepare(`
    SELECT r.*, COALESCE(
      json_array_length(rr.record, '$.review.findings'),
      (SELECT COUNT(*) FROM findings f WHERE f.run = r.key)
    ) AS finding_count
    FROM runs r LEFT JOIN review_records rr ON rr.run = r.key
    WHERE r.repo = ? AND r.state = 'finished'
    ORDER BY r.finished_at DESC, r.seq DESC, r.key DESC
  `), repo)
  return rows.map((row) => ({ ...toRun(row), findingCount: row.finding_count }))
}

/**
 * How a run reads now: an active headless run whose lease ran out is
 * interrupted, and a stopped (abandoned or interrupted) run says how it
 * stopped. `disposition` is undefined for a run still going or finished, and
 * for a stopped run that predates dispositions.
 */
export function runOutcome(run: Pick<Run, 'state' | 'headlessLeaseUntil' | 'disposition'>): { state: RunState; expired: boolean; disposition: Disposition | undefined } {
  const expired = run.state === 'active' && leaseExpired(run)
  const state: RunState = expired ? 'interrupted' : run.state
  const stopped = state === 'abandoned' || state === 'interrupted'
  return { state, expired, disposition: expired ? 'interrupted' : stopped ? run.disposition : undefined }
}

/** A run as `status` and `next` report it: interrupted once a headless lease ran out, what an active run is doing, and how a stopped one stopped. */
export function runDetails(db: Db, run: Run, stages: ReturnType<typeof stagesOf>) {
  const { state, expired, disposition } = runOutcome(run)
  const draft = run.mode === 'headless' && run.headlessLeaseUntil === undefined && !run.coordinatorSession
    && reportDone(db, run.key)
  const stopped = state === 'abandoned' || state === 'interrupted'
  const activity = state !== 'active' ? undefined : draft ? 'draft' : run.waitingFor ? 'waiting'
    : stages.some((row) => row.state === 'running') ? 'analyzing' : 'ready'
  return {
    state, activity, coordinatorSession: run.coordinatorSession, waitingFor: state === 'active' ? run.waitingFor : undefined,
    ...(state === 'active' && run.waitingFor && run.waitingReason ? { waitingReason: run.waitingReason } : {}),
    ...(state === 'active' && run.waitingFor && run.waitingSince ? { waitingSince: run.waitingSince } : {}),
    disposition,
    dispositionDetail: expired ? 'Headless coordinator lease expired' : stopped ? run.dispositionDetail : undefined,
    dispositionAt: expired ? new Date(run.headlessLeaseUntil!).toISOString() : stopped ? run.dispositionAt : undefined,
    replacedBy: run.replacedBy, finishedAt: run.finishedAt,
  }
}

/** The runs of this repository still going, or preparing their workspace, newest first: what the TUI's run picker lists above the finished ones (#124). */
export function activeRuns(db: Db, repo: number): Run[] {
  return allRows<RunRow>(db.prepare("SELECT * FROM runs WHERE repo = ? AND state IN ('active', 'preparing') ORDER BY created_at DESC, key DESC"), repo).map(toRun)
}

/** Which finished runs a report covers: one repository (all when absent), one PR, finished at or after `since` (an ISO timestamp). */
export interface RunFilter {
  repo?: number
  pr?: number
  since?: string
}

/** The SQL condition for `filter` on the runs table aliased `alias`, with its parameters. */
export function runFilterSql({ repo, pr, since }: RunFilter, alias = 'r'): { where: string; params: (number | string)[] } {
  const clauses = [`${alias}.state = 'finished'`]
  const params: (number | string)[] = []
  for (const [column, value] of [['repo', repo], ['pr', pr]] as const) {
    if (value === undefined) continue
    clauses.push(`${alias}.${column} = ?`)
    params.push(value)
  }
  if (since !== undefined) {
    clauses.push(`${alias}.finished_at >= ?`)
    params.push(since)
  }
  return { where: clauses.join(' AND '), params }
}

/** Finished runs matching `filter`, oldest first, each with its repository key. */
export function finishedRunsWhere(db: Db, filter: RunFilter): (Run & { repository: string })[] {
  const { where, params } = runFilterSql(filter)
  const rows = allRows<RunRow & { repository: string }>(db.prepare(`
    SELECT r.*, p.key AS repository FROM runs r JOIN repos p ON p.id = r.repo
    WHERE ${where} ORDER BY r.finished_at, p.key, r.pr, r.seq
  `), ...params)
  return rows.map((row) => ({ ...toRun(row), repository: row.repository }))
}

export function retentionCandidates(
  db: Db, repo: number, open: ReadonlySet<number>, policy: { perPr?: number; days?: number }, except?: number,
): Run[] {
  const at = Date.now()
  const rows = allRows<RunRow & { rank: number; newest_seq: number; baseline: number }>(db.prepare(`
    SELECT r.*,
      ROW_NUMBER() OVER (PARTITION BY r.pr, ${reviewHistorySql('r')} ORDER BY r.finished_at DESC, r.seq DESC) AS rank,
      MAX(r.seq) OVER (PARTITION BY r.pr, ${reviewHistorySql('r')}) AS newest_seq,
      EXISTS (SELECT 1 FROM runs successor
              WHERE successor.repo = r.repo AND successor.previous = r.id AND successor.state IN ('active', 'preparing')) AS baseline
    FROM runs r WHERE r.repo = ? AND r.state = 'finished'
    ORDER BY r.pr, rank
  `), repo)
  return rows.filter((row) => {
    // A target other than a PR never closes: its newest run stays, as an open PR's does.
    if (row.baseline || (row.rank === 1 && (open.has(row.pr) || row.pr < 0)) || (row.pr === except && row.seq === row.newest_seq)) return false
    return (policy.perPr !== undefined && row.rank > policy.perPr) ||
      (policy.days !== undefined && row.finished_at !== null &&
        Date.parse(row.finished_at) < at - policy.days * 86_400_000)
  }).map(toRun)
}

/** Called under the write lock so cleanup and a new run cannot claim the PR together. */
function prCleanupInProgress(db: Db, repo: number, pr: number): boolean {
  const claim = db.prepare('SELECT pid FROM pr_cleanup WHERE repo = ? AND pr = ?').get(repo, pr) as { pid: number } | undefined
  if (!claim) return false
  try {
    process.kill(claim.pid, 0)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    releasePrCleanup(db, repo, pr, claim.pid)
    return false
  }
}

export function claimPrCleanup(db: Db, repo: number, pr: number, protectActive: boolean): boolean {
  return transaction(db, () => {
    if (prCleanupInProgress(db, repo, pr) || preparingRun(db, repo, pr)) return false
    if (protectActive && db.prepare("SELECT 1 FROM runs WHERE repo = ? AND pr = ? AND state = 'active'").get(repo, pr)) return false
    db.prepare('INSERT INTO pr_cleanup (repo, pr, pid) VALUES (?, ?, ?)').run(repo, pr, process.pid)
    return true
  })
}

export function releasePrCleanup(db: Db, repo: number, pr: number, pid = process.pid): void {
  db.prepare('DELETE FROM pr_cleanup WHERE repo = ? AND pr = ? AND pid = ?').run(repo, pr, pid)
}

export function deleteFinishedRun(db: Db, run: Run): void {
  db.prepare("DELETE FROM runs WHERE key = ? AND state = 'finished'").run(run.key)
}

/** Delete these PRs' runs and dependent records in the named worktree. */
export function deletePrs(db: Db, repo: number, root: string, prs: number[], history: boolean): number {
  return Number(db.prepare(`
    DELETE FROM runs WHERE repo = ? AND root = ? AND pr IN (SELECT value FROM json_each(?))
      AND (? OR state <> 'finished')
  `).run(repo, root, JSON.stringify(prs), Number(history)).changes)
}

/** PRs with unfinished runs in this worktree, including finished runs when requested. */
export function recordedPrs(db: Db, repo: number, root: string, history: boolean): number[] {
  return (allRows<{ pr: number }>(db.prepare("SELECT DISTINCT pr FROM runs WHERE repo = ? AND root = ? AND (? OR state <> 'finished') ORDER BY pr"), repo, root, Number(history))).map((r) => r.pr)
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
 * `history`, also its finished runs and completion receipts. Finished runs
 * keep their stages, findings and usage otherwise. Run numbering is kept
 * either way, so a worker still unwinding can't reach a new run by its old id.
 * Other repos' rows are never touched.
 */
export function purgeRepo(db: Db, repo: number, history: boolean): void {
  transaction(db, () => {
    if (history) {
      db.prepare('DELETE FROM runs WHERE repo = ?').run(repo)
      db.prepare('DELETE FROM review_queue WHERE repo = ?').run(repo)
    } else {
      db.prepare("DELETE FROM runs WHERE repo = ? AND state <> 'finished'").run(repo)
      db.prepare('DELETE FROM review_queue WHERE repo = ? AND completed = 0').run(repo)
    }
  })
}

/** Where a run's files are, as the current worktree should name them: relative when it's this worktree, else absolute. */
export const workspaceFrom = (run: Run, root: string) => (run.root === root ? run.workspace : join(run.root, run.workspace))
