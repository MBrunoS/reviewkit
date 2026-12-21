/**
 * What the state database records about a run: the `Run` record and its
 * stored settings (`RunConfig`), the getters that read runs and their stages,
 * how a run reads now (`runOutcome`, `runDetails`), finished review records
 * and the hashes of the files a run wrote. Changing a run's state is
 * run-lifecycle.ts's job.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RecordedPurpose } from './profiles'
import type { Review } from './check-review'
import { loadConfig, mergeConfig, type ReviewConfig } from './config'
import type { Coverage, Escalation, RouteRecord } from './lite-misses'
import type { Scope } from './scope'
import type { Host, UserSettings } from './settings'
import type { FastApprovalInput } from './fast-approval'
import { prKey } from './target'
import { STAGES, workspaceOf, type RunState, type Stage, type StageRow, type StageState } from './runs'
import { allRows, type Db } from './db'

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
  models: Record<Host, UserSettings['models'][Host]>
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
  /**
   * The host whose agent sessions `run drive` launches for this run (#161).
   * Set when the launcher first claims it; absent on a run nobody drove.
   */
  driver?: Host
  /**
   * A stack review's PRs, bottom first: each one's head, the head of what it
   * builds on (the stack's base for the bottom PR), and the commits that are
   * its own (`parent..head`), which findings are attributed by. Absent for any other target.
   */
  stack?: { number: number; head: string; parent: string; commits: string[] }[]
  /** `run start --post`: the reviewer asked to post the review. It doesn't keep the run open: the post is a task on the run until it is sent (#158). */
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

/**
 * What a run still going waits for a person for: its estimate's confirmation,
 * the reviewer (closeout, or an answer in their session), or a decision on a
 * spent budget in a run ReviewKit drives (#161), which its launcher left there.
 */
export type WaitingFor = 'confirmation' | 'reviewer' | 'budget'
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
  /** The target key (target.ts): `pr-<N>`, `commit-<sha12>`, `range-<sha12>-<sha12>`, `stack-<sha12>-<sha12>` or `uncommitted-<sha12>`. */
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
  /** What the run waits for, in a few words ("the headless draft is ready to finish"). Absent for a wait recorded without one, or before #153. */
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

export interface RunRow {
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

export const toRun = (r: RunRow): Run => ({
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

export function runByKey(db: Db, key: number): Run | undefined {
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
  return STAGES.map((stage) => {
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

/**
 * Whether ReviewKit launches this run's agent sessions (#161): a headless
 * draft, or an interactive run `run drive` drives. Nobody is in those
 * sessions, so they run no PR code, ask nothing, stop at the report and never
 * finish. Whether the review is an advisory draft is `mode`'s, not this.
 */
export const launched = (run: Pick<Run, 'mode' | 'config'>): boolean => run.mode === 'headless' || run.config?.driver !== undefined

/**
 * Whether the run's hand-off is its launcher's (#185): an interactive run `run drive` drives
 * (it has a driver) gets no hand-off session; `handOffDrive` records it after the report.
 * The person's own review, never driven, is unaffected.
 */
export const launcherHandoff = (run: Partial<Pick<Run, 'mode' | 'config'>>): boolean => run.mode === 'interactive' && run.config?.driver !== undefined

/** Why no session claims, begins, completes or fails a driven run's hand-off (#185). */
export const HANDOFF_HELD = 'a review ReviewKit runs has no hand-off session: its launcher records the hand-off once the report is done'

export const leaseExpired = (run: Pick<Run, 'headlessLeaseUntil'>) => run.headlessLeaseUntil !== undefined && run.headlessLeaseUntil <= Date.now()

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

/**
 * The runs a launcher is running now, in every repository: active, with a
 * lease that hasn't run out (`run drive`). What the
 * plan path's limit counts (#161): a run in a person's own agent session
 * holds no lease, and isn't ReviewKit's to count.
 */
export function launchedRuns(db: Db, now = Date.now()): Run[] {
  return allRows<RunRow>(db.prepare("SELECT * FROM runs WHERE state = 'active' AND headless_lease_until > ? ORDER BY created_at, key"), now).map(toRun)
}

/** Where a run's files are, as the current worktree should name them: relative when it's this worktree, else absolute. */
export const workspaceFrom = (run: Run, root: string) => (run.root === root ? run.workspace : join(run.root, run.workspace))
