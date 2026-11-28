/**
 * What happened to each finding after its run: the lifecycle of findings
 * across the runs of one PR. Local and internal to the state database;
 * `review.json` does not carry it.
 *
 *   new / still there / resolved   derived when a run finishes, against the PR's earlier finished runs
 *   filed / dismissed              the reviewer's decision, recorded at finish or later
 *
 * A dismissal has a kind (DISMISSAL_KINDS): why the finding was rejected.
 * Dismissals recorded before kinds existed read as `unknown`.
 * The same point dismissed as contradicted or decided on two or more PRs
 * suggests a non-findings entry (nonFindingSuggestions).
 *
 * A *track* is one finding followed across runs: the ID of the finding that
 * first raised it. Later runs join a track when their finding matches it by
 * fingerprint (fingerprint.ts), the same match `--since-last` and `compare` use.
 *
 * Runs finished before this existed have no rows and a null
 * `runs.findings_tracked_at`: their findings' status is unknown, never new.
 *
 * A PR here is any target (target.ts): its runs share `runs.pr`.
 * `targetFindings` merges them into one review of the target, and
 * `resolvedSection` is what the posted review says it resolved.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Review } from './check-review'
import { fingerprint, matchFindings, normalizeText } from './fingerprint'
import { findingsOf, type Finding } from './findings'
import { SCOPE_RULE } from './scope'
import { countsAsReview, reviewHistorySql } from './profiles'
import { codeSpan, escapeInline } from './markdown'
import { allRows, targetKeyOf, transaction, type Db } from './db'
import { reviewRecordOf, runsOf, reportDone, type Run } from './run-records'
import { Refused } from './run-lifecycle'
import { confirmedSql, runFilterSql, type RunFilter } from './history'
import { latestBySubject, originText, recordAction, type ActionOrigin, type RunAction } from './actions'

export const LIFECYCLE = ['new', 'still there', 'resolved'] as const
export const DECISIONS = ['filed', 'dismissed'] as const
export type Lifecycle = (typeof LIFECYCLE)[number]
export type Decision = (typeof DECISIONS)[number]
/**
 * Why the reviewer dismissed a finding:
 *   contradicted   the code shows it's handled; the reason cites a path:line
 *   decided        decided outside the code; the reason says where
 *   not-worth-it   valid, but not worth acting on
 */
export const DISMISSAL_KINDS = ['contradicted', 'decided', 'not-worth-it'] as const
export type DismissalKind = (typeof DISMISSAL_KINDS)[number]
/** A dismissal's kind as read back: `unknown` for one recorded before kinds existed. */
export type ReadDismissalKind = DismissalKind | 'unknown'
export const READ_DISMISSAL_KINDS = [...DISMISSAL_KINDS, 'unknown'] as const

/** A `path:line` or `path:start-end` citation, such as `src/a.ts:12`, standing on its own or in quotes, backticks or brackets. */
const CITATION = /(?:^|[\s(\[`'"])([^\s:()[\]`'"<>,;]+):(\d+)(?:-\d+)?(?=$|[\s)\]`'",.;])/g

/** Whether `reason` cites a location as `path:line`. The path needs a `/` or a `.`, so a time (`10:30`) or a URL's port doesn't count. */
export function citesLocation(reason: string): boolean {
  for (const [, path, line] of reason.matchAll(CITATION)) {
    if (/[./]/.test(path) && /[a-z]/i.test(path) && !path.includes('//') && Number(line) > 0) return true
  }
  return false
}

/** Why a dismissal of `kind` with `reason` is refused, or undefined when it's accepted. */
export function dismissalProblem(kind: string | undefined, reason: string | undefined): string | undefined {
  const kinds = DISMISSAL_KINDS.join(', ')
  if (kind === undefined) return `finding dismiss needs --kind: one of ${kinds}`
  if (!(DISMISSAL_KINDS as readonly string[]).includes(kind)) return `unknown --kind ${kind}: use one of ${kinds}`
  if (kind === 'contradicted' && !(reason && citesLocation(reason))) {
    return '--kind contradicted needs a --reason that cites the code that handles it as path:line, such as src/a.ts:12'
  }
  if (kind === 'decided' && !reason) return '--kind decided needs a --reason saying where it was decided: a link or a short note'
  return undefined
}
/** `unknown`: raised by a run that finished before statuses were recorded. */
export type Status = Lifecycle | Decision | 'unknown'

/** The parts of a finding the lifecycle keeps, so a status still reads after the run is trimmed or the finding removed. */
export interface Snapshot {
  findingId: string
  rule: string
  path?: string
  startLine?: number
  endLine?: number
  quote?: string
  /** Only for findings without a path, whose fingerprint is their evidence. */
  evidence?: string
  /** Models that raised the claim, when known. */
  models: string[]
}

export interface TrackedFinding extends Snapshot {
  track: string
  fingerprint: string
  status: Status
  reason?: string
  /** Why it was dismissed, when its status is dismissed. */
  dismissalKind?: ReadDismissalKind
  /** The run that set this status. */
  run: string
}

type ReviewFinding = Review['findings'][number]

function snapshot(finding: ReviewFinding | Finding): Snapshot {
  const evidence = typeof finding.evidence === 'string' ? finding.evidence : finding.evidence.text
  const models = 'sourceModels' in finding && Array.isArray(finding.sourceModels) ? [...finding.sourceModels] : []
  return 'path' in finding && finding.path
    ? { findingId: finding.findingId, rule: finding.rule, path: finding.path, startLine: finding.startLine, endLine: finding.endLine, quote: finding.quote, models }
    : { findingId: finding.findingId, rule: finding.rule, evidence, models }
}

/** A run's findings as the lifecycle compares them: its stored review, else its recorded findings. */
export function runFindings(db: Db, run: number): Snapshot[] {
  const review = reviewRecordOf(db, run)?.review
  return review ? review.findings.map(snapshot) : findingsOf(db, run).map(snapshot)
}

interface StatusRow {
  /** The run's key. */
  run: number
  finding_id: string
  kind: 'lifecycle' | 'decision'
  status: Lifecycle | Decision
  track: string | null
  fingerprint: string
  rule: string
  path: string | null
  start_line: number | null
  end_line: number | null
  quote: string | null
  evidence: string | null
  models: string
  reason: string | null
  dismissal_kind: DismissalKind | null
  run_id: string
  pr: number
  repo: number
}

/** The kind of a dismissal row: unknown when it was recorded before kinds. Undefined for any other row. */
const kindOf = (row: Pick<StatusRow, 'status' | 'dismissal_kind'>): ReadDismissalKind | undefined =>
  row.status === 'dismissed' ? row.dismissal_kind ?? 'unknown' : undefined

const fromRow = (row: StatusRow): Snapshot => ({
  findingId: row.finding_id, rule: row.rule,
  ...(row.path === null
    ? { evidence: row.evidence ?? '' }
    : { path: row.path, startLine: row.start_line ?? undefined, endLine: row.end_line ?? undefined, quote: row.quote ?? '' }),
  models: JSON.parse(row.models) as string[],
})

/** Status rows of finished runs, oldest first, with a run's decisions after its lifecycle. An unconfirmed headless draft's rows are left out (confirmedSql). */
function statusRows(db: Db, where: string, ...params: (number | string)[]): StatusRow[] {
  return allRows<StatusRow>(db.prepare(`
    SELECT s.*, r.id AS run_id, r.pr, r.repo FROM finding_status s JOIN runs r ON r.key = s.run
    WHERE r.state = 'finished' AND s.track IS NOT NULL AND ${confirmedSql('r')} AND ${where}
    ORDER BY r.seq, CASE s.kind WHEN 'lifecycle' THEN 0 ELSE 1 END, s.id
  `), ...params)
}

/** Finished runs of this PR before `run`, newest first, and whether each recorded statuses. Unconfirmed headless drafts are left out (confirmedSql). */
function earlierRuns(db: Db, run: Run) {
  return allRows<{ key: number; id: string; head: string; tracked: number }>(db.prepare(
    `SELECT key, id, head, findings_tracked_at IS NOT NULL AS tracked FROM runs WHERE repo = ? AND pr = ? AND state = 'finished' AND seq < ? AND ${reviewHistorySql()} AND ${confirmedSql()} ORDER BY seq DESC`,
  ), run.repo, run.pr, run.seq)
}

/** One track as its status rows tell it. */
interface TrackRows {
  /** The latest row: it sets the status, as `ledger` reads it. */
  latest: StatusRow
  /** The first row, whatever its kind. */
  first: StatusRow
  /** Its new and still there rows, oldest first: the runs that raised it. */
  raised: StatusRow[]
  /** The latest decision. */
  decision?: StatusRow
}

/** Status rows grouped by track, in the order `statusRows` gives them. */
function tracksOf(rows: StatusRow[]): Map<string, TrackRows> {
  const tracks = new Map<string, TrackRows>()
  for (const row of rows) {
    const track = tracks.get(row.track!) ?? { latest: row, first: row, raised: [] }
    track.latest = row
    if (row.kind === 'decision') track.decision = row
    else if (row.status !== 'resolved') track.raised.push(row)
    tracks.set(row.track!, track)
  }
  return tracks
}

/**
 * Where each finding of this PR stood before `run`: the latest status of every
 * track in the PR's earlier finished runs. When none of them recorded statuses,
 * the newest one's findings stand in, with status unknown.
 */
export function ledger(db: Db, run: Run): (TrackedFinding & { head: string })[] {
  const earlier = earlierRuns(db, run)
  if (!earlier.length) return []
  if (!earlier.some(({ tracked }) => tracked)) {
    const last = earlier[0]
    return runFindings(db, last.key).map((f) => ({
      ...f, track: f.findingId, fingerprint: fingerprint(f), status: 'unknown' as const, run: last.id, head: last.head,
    }))
  }
  const heads = new Map(earlier.map(({ id, head }) => [id, head]))
  const tracks = tracksOf(statusRows(db, 'r.repo = ? AND r.pr = ? AND r.seq < ?', run.repo, run.pr, run.seq))
  return [...tracks].map(([track, { latest: row }]) => ({
    ...fromRow(row), track, fingerprint: row.fingerprint, status: row.status,
    ...(row.reason ? { reason: row.reason } : {}), ...(kindOf(row) ? { dismissalKind: kindOf(row) } : {}),
    run: row.run_id, head: heads.get(row.run_id)!,
  }))
}

const OPEN: readonly Status[] = ['new', 'still there', 'filed', 'unknown']

/**
 * The baseline findings an incremental run should know about: open ones to
 * revalidate, dismissed ones not to raise again without new evidence. A
 * dismissed one carries its `dismissalKind`, so the report knows why.
 */
export function baselineFindings(db: Db, run: Run) {
  const strip = ({ head: _head, track: _track, fingerprint: _print, ...finding }: TrackedFinding & { head: string }) => finding
  const entries = ledger(db, run)
  return {
    open: entries.filter(({ status }) => OPEN.includes(status)).map(strip),
    dismissed: entries.filter(({ status }) => status === 'dismissed').map(strip),
  }
}
export type BaselineFindings = ReturnType<typeof baselineFindings>

const insert = (db: Db) => db.prepare(`
  INSERT INTO finding_status (run, finding_id, kind, status, track, fingerprint, rule, path, start_line, end_line, quote, evidence, models, reason, dismissal_kind, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`)

function save(
  db: Db, run: Run, kind: 'lifecycle' | 'decision', status: Lifecycle | Decision, finding: Snapshot, track: string | null,
  reason?: string, dismissalKind?: DismissalKind | null,
): void {
  insert(db).run(run.key, finding.findingId, kind, status, track, fingerprint(finding), finding.rule, finding.path ?? null,
    finding.startLine ?? null, finding.endLine ?? null, finding.path ? finding.quote ?? null : null, finding.path ? null : finding.evidence ?? null,
    JSON.stringify(finding.models), reason ?? null, dismissalKind ?? null, new Date().toISOString())
}

function decisionsOf(db: Db, run: Run): StatusRow[] {
  return allRows<StatusRow>(db.prepare("SELECT s.*, ? AS run_id, ? AS pr, ? AS repo FROM finding_status s WHERE run = ? AND kind = 'decision' ORDER BY id"), run.id, run.pr, run.repo, run.key)
}

/**
 * What a finishing run records against the PR's earlier runs, without writing
 * it: the earlier findings it raises again (`matched`), its findings no earlier
 * run raised (`added`), and the earlier open findings it resolves. A finding
 * the reviewer dismissed and then removed from the report still counts as
 * raised by this run. One not raised again is resolved, unless the reviewer
 * dismissed it or the code it was raised on is unchanged.
 */
function lifecycleOutcome(db: Db, run: Run) {
  const final = runFindings(db, run.key)
  const decided = decisionsOf(db, run)
  const ids = new Set(final.map(({ findingId }) => findingId))
  const raised = [...final, ...decided.filter((row) => !ids.has(row.finding_id)).map(fromRow)]
  const candidates = ledger(db, run).filter(({ status }) => status !== 'resolved')
  const { matched, added, removed } = matchFindings(candidates, raised)
  const resolved = removed.filter((entry) => entry.status !== 'dismissed' && entry.head !== run.head)
  return { final, decided, matched, added, resolved }
}

/**
 * Record new, still there and resolved for a finishing run (lifecycleOutcome),
 * and attach its decisions to their tracks. Safe to repeat: a finish retry
 * replaces the run's lifecycle rows.
 */
export function recordLifecycle(db: Db, run: Run): void {
  // A run that isn't code-review history (a QA run) looks for no findings, so it can't resolve or carry any.
  if (!countsAsReview(run)) return
  transaction(db, () => {
    const { final, decided, matched, added, resolved } = lifecycleOutcome(db, run)
    db.prepare("DELETE FROM finding_status WHERE run = ? AND kind = 'lifecycle'").run(run.key)
    const tracks = new Map<string, string>()
    for (const { before, after } of matched) {
      save(db, run, 'lifecycle', 'still there', after, before.track)
      tracks.set(after.findingId, before.track)
    }
    for (const finding of added) {
      save(db, run, 'lifecycle', 'new', finding, finding.findingId)
      tracks.set(finding.findingId, finding.findingId)
    }
    for (const entry of resolved) save(db, run, 'lifecycle', 'resolved', entry, entry.track)
    const current = new Map(final.map((f) => [f.findingId, f]))
    for (const row of decided) {
      db.prepare('DELETE FROM finding_status WHERE run = ? AND kind = ? AND finding_id = ?').run(run.key, 'decision', row.finding_id)
      save(db, run, 'decision', row.status, current.get(row.finding_id) ?? fromRow(row), tracks.get(row.finding_id) ?? row.finding_id,
        row.reason ?? undefined, row.dismissal_kind)
    }
    db.prepare('UPDATE runs SET findings_tracked_at = ? WHERE key = ?').run(new Date().toISOString(), run.key)
  })
}

/**
 * Record that the reviewer filed or dismissed findings of a run. Allowed once
 * the run's report is done, and after it finished. A later decision on the
 * same finding of the same run replaces the earlier one. A dismissal needs a
 * `kind` (dismissalProblem); filing takes none.
 */
export function recordDecision(db: Db, run: Run, findingIds: string[], status: Decision, reason?: string, kind?: string, who: ActionOrigin = { origin: 'cli' }): void {
  if (status === 'filed' && kind !== undefined) throw new Refused('--kind is only for finding dismiss')
  const problem = status === 'dismissed' ? dismissalProblem(kind, reason) : undefined
  if (problem) throw new Refused(problem)
  const dismissalKind = status === 'dismissed' ? kind as DismissalKind : null
  transaction(db, () => {
    const current = db.prepare('SELECT state, headless_lease_until, findings_tracked_at FROM runs WHERE key = ?').get(run.key) as
      { state: Run['state']; headless_lease_until: number | null; findings_tracked_at: string | null } | undefined
    if (!current || (current.state !== 'active' && current.state !== 'finished')) throw new Refused(`run ${run.id} is ${current?.state ?? 'missing'}`)
    if (current.state === 'active' && current.headless_lease_until !== null) throw new Refused('headless Phase A cannot file or dismiss findings; the reviewer does at finish')
    if (current.state === 'active' && !reportDone(db, run.key)) {
      throw new Refused(`run ${run.id} has no completed report yet; file or dismiss findings at finish`)
    }
    const known = new Map([...findingsOf(db, run.key).map(snapshot), ...runFindings(db, run.key)].map((f) => [f.findingId, f]))
    findingIds = resolveFindingIds(known.keys(), findingIds, run.id)
    const missing = findingIds.find((id) => !known.has(id))
    if (missing) throw new Refused(`no finding ${missing} in run ${run.id}`)
    const lifecycleTrack = db.prepare("SELECT track FROM finding_status WHERE run = ? AND kind = 'lifecycle' AND finding_id = ? AND status <> 'resolved'")
    for (const id of new Set(findingIds)) {
      db.prepare("DELETE FROM finding_status WHERE run = ? AND kind = 'decision' AND finding_id = ?").run(run.key, id)
      // Before finish the track is unknown; recordLifecycle attaches it.
      const track = current.findings_tracked_at ? (lifecycleTrack.get(run.key, id) as { track: string } | undefined)?.track ?? id : null
      save(db, run, 'decision', status, known.get(id)!, track, reason, dismissalKind)
      recordAction(db, run, status === 'filed' ? 'file' : 'dismiss', id, { ...(reason ? { reason } : {}), ...(dismissalKind ? { dismissalKind } : {}) }, who)
    }
  })
}

/** A finding `finding reopen` undid the decision on, and the earlier decision that is in force again, if an earlier run holds one. */
export interface Reopened {
  findingId: string
  /** The latest decision on the same finding in an earlier finished run of the target: undoing a newer one brings it back, as an undo does. */
  stands?: { status: Decision; run: string; findingId: string; reason?: string; dismissalKind?: ReadDismissalKind }
  /** The decision on the same finding in a later run of the target, which is the one in force: undoing this older one doesn't open it. */
  newer?: { status: Decision; run: string; findingId: string; reason?: string; dismissalKind?: ReadDismissalKind }
}

/** The shortest prefix of a finding id commands accept for the whole id. */
export const ID_PREFIX_MIN = 4

/**
 * Each given finding id as the whole id it names: the id itself, or the one
 * known id it starts (at least `ID_PREFIX_MIN` characters). An id no known one
 * starts is left as given, for the caller's own refusal; one that starts two
 * or more is refused, naming them.
 */
export function resolveFindingIds(known: Iterable<string>, given: readonly string[], runId: string): string[] {
  const all = [...known]
  return given.map((id) => {
    if (all.includes(id) || id.length < ID_PREFIX_MIN) return id
    const matches = all.filter((k) => k.startsWith(id))
    if (matches.length > 1) throw new Refused(`${id} starts more than one finding of run ${runId}: ${matches.join(', ')}; give more of the id`)
    return matches[0] ?? id
  })
}

/**
 * Undo the reviewer's decision on findings of a run (`finding reopen`), the
 * way an undo does: each loses this run's decision, so it's open again, unless
 * an earlier run of the target holds a decision on the same finding (its
 * track), which is then in force again, as before this run's replaced it
 * (`stands`): that one is undone on its own run, with another reopen. Either
 * way the next incremental run reads what's in force. Allowed when a decision
 * is, and refused for a finding with no decision on this run. The decision
 * it undid stays in `run_actions`.
 */
export function reopenFindings(db: Db, run: Run, findingIds: string[], who: ActionOrigin = { origin: 'cli' }): Reopened[] {
  return transaction(db, () => {
    const current = db.prepare('SELECT state, headless_lease_until FROM runs WHERE key = ?').get(run.key) as
      { state: Run['state']; headless_lease_until: number | null } | undefined
    if (!current || (current.state !== 'active' && current.state !== 'finished')) throw new Refused(`run ${run.id} is ${current?.state ?? 'missing'}`)
    if (current.state === 'active' && current.headless_lease_until !== null) throw new Refused('headless Phase A cannot reopen findings')
    const decisions = new Map(decisionsOf(db, run).map((row) => [row.finding_id, row]))
    findingIds = resolveFindingIds(decisions.keys(), findingIds, run.id)
    const missing = findingIds.find((id) => !decisions.has(id))
    if (missing) {
      throw new Refused(`no decision on ${missing} in run ${run.id} to undo; \`reviewkit finding status ${run.pr > 0 ? run.pr : run.target}\` shows which run each decision is on`)
    }
    const reopened: Reopened[] = []
    for (const id of new Set(findingIds)) {
      const row = decisions.get(id)!
      db.prepare("DELETE FROM finding_status WHERE run = ? AND kind = 'decision' AND finding_id = ?").run(run.key, id)
      recordAction(db, run, 'reopen', id, {
        was: row.status, ...(row.reason ? { reason: row.reason } : {}), ...(row.dismissal_kind ? { dismissalKind: row.dismissal_kind } : {}),
      }, who)
      const earlier = row.track === null ? undefined : db.prepare(`
        SELECT s.*, r.id AS run_id FROM finding_status s JOIN runs r ON r.key = s.run
        WHERE r.repo = ? AND r.pr = ? AND r.state = 'finished' AND r.seq < ? AND s.kind = 'decision' AND s.track = ?
        ORDER BY r.seq DESC, s.id DESC LIMIT 1
      `).get(run.repo, run.pr, run.seq, row.track) as StatusRow | undefined
      // A later run's decision on the same finding is the one in force: undoing this older one changes nothing you see.
      const later = row.track === null ? undefined : db.prepare(`
        SELECT s.*, r.id AS run_id FROM finding_status s JOIN runs r ON r.key = s.run
        WHERE r.repo = ? AND r.pr = ? AND r.state IN ('active', 'finished') AND r.seq > ? AND s.kind = 'decision' AND s.track = ?
        ORDER BY r.seq DESC, s.id DESC LIMIT 1
      `).get(run.repo, run.pr, run.seq, row.track) as StatusRow | undefined
      reopened.push({
        findingId: id,
        ...(later ? {
          newer: {
            status: later.status as Decision, run: later.run_id, findingId: later.finding_id,
            ...(later.reason ? { reason: later.reason } : {}), ...(kindOf(later) ? { dismissalKind: kindOf(later)! } : {}),
          },
        } : {}),
        ...(earlier ? {
          stands: {
            status: earlier.status as Decision, run: earlier.run_id, findingId: earlier.finding_id,
            ...(earlier.reason ? { reason: earlier.reason } : {}), ...(kindOf(earlier) ? { dismissalKind: kindOf(earlier)! } : {}),
          },
        } : {}),
      })
    }
    return reopened
  })
}

/** Who recorded a decision, and when: from its latest file or dismiss action. Absent for decisions recorded before actions (#158). */
export interface DecisionOrigin { via: string; at: string }
const originOf = (action: RunAction | undefined): DecisionOrigin | undefined =>
  action && { via: originText(action), at: action.at }

/** Each finding's latest file or dismiss action on a run, read once per run. */
function decisionOrigins(db: Db): (runKey: number, findingId: string) => DecisionOrigin | undefined {
  const byRun = new Map<number, Map<string, RunAction>>()
  return (key, findingId) => {
    if (!byRun.has(key)) byRun.set(key, latestBySubject(db, { key }, ['file', 'dismiss']))
    return originOf(byRun.get(key)!.get(findingId))
  }
}

/** Each finding of a run with its lifecycle status and the reviewer's decision. Unknown when the run predates statuses. */
/**
 * Each finding's title in the run's review: its stored record once finished,
 * else the workspace's review.json. Empty when neither has titles (a
 * Markdown-only review, a cleaned workspace).
 */
function findingTitles(db: Db, run: Run): Map<string, string> {
  let findings: { findingId?: unknown; title?: unknown }[] | undefined = reviewRecordOf(db, run.key)?.review?.findings
  if (!findings) {
    try {
      const read = JSON.parse(readFileSync(join(run.root, run.workspace, 'review.json'), 'utf8')) as { findings?: unknown }
      findings = Array.isArray(read.findings) ? read.findings : undefined
    } catch { findings = undefined }
  }
  return new Map((findings ?? []).flatMap((f) => typeof f?.findingId === 'string' && typeof f.title === 'string' && f.title ? [[f.findingId, f.title] as const] : []))
}

export function runStatus(db: Db, run: Run) {
  const tracked = (db.prepare('SELECT findings_tracked_at FROM runs WHERE key = ?').get(run.key) as { findings_tracked_at: string | null }).findings_tracked_at !== null
  const rows = allRows<StatusRow>(db.prepare('SELECT * FROM finding_status WHERE run = ? ORDER BY id'), run.key)
  const lifecycle = new Map(rows.filter((r) => r.kind === 'lifecycle' && r.status !== 'resolved').map((r) => [r.finding_id, r.status]))
  const decision = new Map(rows.filter((r) => r.kind === 'decision').map((r) => [r.finding_id, r]))
  const origin = decisionOrigins(db)
  const titles = findingTitles(db, run)
  const findings = runFindings(db, run.key).map((f) => ({
    ...f,
    ...(titles.get(f.findingId) ? { title: titles.get(f.findingId)! } : {}),
    status: (tracked ? lifecycle.get(f.findingId) ?? 'unknown' : 'unknown') as Status,
    decision: decision.get(f.findingId)?.status ?? null,
    ...(decision.has(f.findingId) && origin(run.key, f.findingId) ? { decidedBy: origin(run.key, f.findingId)! } : {}),
    ...(decision.get(f.findingId)?.reason ? { reason: decision.get(f.findingId)!.reason! } : {}),
    ...(decision.has(f.findingId) && kindOf(decision.get(f.findingId)!) ? { dismissalKind: kindOf(decision.get(f.findingId)!)! } : {}),
  }))
  const resolved = rows.filter((r) => r.kind === 'lifecycle' && r.status === 'resolved').map(fromRow)
  return { run: run.id, tracked, findings, resolved }
}

/**
 * Findings a run raised that its final review left out: the reviewer decided
 * on them at finish (filed or dismissed) and then removed them from the
 * report. `recordLifecycle` still records them as raised by the run (new or
 * still there), so they count wherever the lifecycle does. Empty for a run
 * that predates statuses. Their source stages went with the review that was
 * replaced, so callers must not guess them.
 */
export function withdrawnFindings(db: Db, run: Run): (Snapshot & {
  track: string; status: Lifecycle; decision: Decision | null; reason?: string; dismissalKind?: ReadDismissalKind
})[] {
  const final = new Set(runFindings(db, run.key).map(({ findingId }) => findingId))
  const rows = allRows<StatusRow>(db.prepare('SELECT * FROM finding_status WHERE run = ? AND track IS NOT NULL ORDER BY id'), run.key)
  const decisions = new Map(rows.filter((r) => r.kind === 'decision').map((r) => [r.finding_id, r]))
  return rows
    .filter((r) => r.kind === 'lifecycle' && r.status !== 'resolved' && !final.has(r.finding_id))
    .map((r) => {
      const decision = decisions.get(r.finding_id)
      return {
        ...fromRow(r), track: r.track!, status: r.status as Lifecycle, decision: (decision?.status as Decision | undefined) ?? null,
        ...(decision?.reason ? { reason: decision.reason } : {}),
        ...(decision && kindOf(decision) ? { dismissalKind: kindOf(decision)! } : {}),
      }
    })
}

/**
 * Each finding's lifecycle track in a finished run, and the findings the run
 * resolved. A track is the ID the finding had in the first run of the PR that
 * raised it, so it links one finding across runs. Empty for a run that
 * predates statuses.
 */
export function runTracks(db: Db, run: Run): { tracks: Map<string, string>; resolved: { findingId: string; track: string; rule: string }[] } {
  const rows = allRows<Pick<StatusRow, 'finding_id' | 'status' | 'track' | 'rule'>>(db.prepare("SELECT finding_id, status, track, rule FROM finding_status WHERE run = ? AND kind = 'lifecycle' AND track IS NOT NULL ORDER BY id"), run.key)
  const tracks = new Map<string, string>()
  const resolved: { findingId: string; track: string; rule: string }[] = []
  for (const row of rows) {
    if (row.status === 'resolved') resolved.push({ findingId: row.finding_id, track: row.track!, rule: row.rule })
    else tracks.set(row.finding_id, row.track!)
  }
  return { tracks, resolved }
}

/** A run as the target view names it: what people type, and the head it reviewed. */
export interface RunRef {
  id: string
  head: string
}

/** An earlier finding a run no longer raises, with the run that last raised it. */
export interface ResolvedFinding extends Snapshot {
  track: string
  /** The finding's title in that run's review, when its review has one. */
  title?: string
  raisedBy: RunRef
}

/**
 * The earlier findings of its PR that `run` resolves, and the newest earlier
 * finished run they are resolved since. Before finish, what finishing it would
 * record (lifecycleOutcome), so the posted review can say so; once finished,
 * what it recorded. Empty for a run that isn't code-review history.
 */
export function resolvedFindings(db: Db, run: Run): { since: RunRef | null; findings: ResolvedFinding[] } {
  const earlier = earlierRuns(db, run)
  const since = earlier.length ? { id: earlier[0].id, head: earlier[0].head } : null
  if (!countsAsReview(run) || !since) return { since, findings: [] }
  const tracked = (db.prepare('SELECT findings_tracked_at FROM runs WHERE key = ?').get(run.key) as { findings_tracked_at: string | null }).findings_tracked_at !== null
  let entries: (TrackedFinding & { head: string })[]
  if (tracked) {
    const recorded = new Set(runTracks(db, run).resolved.map(({ track }) => track))
    entries = ledger(db, run).filter(({ track }) => recorded.has(track))
  } else entries = lifecycleOutcome(db, run).resolved
  const titles = new Map<string, Map<string, string>>()
  const titleOf = (runId: string, findingId: string) => {
    if (!titles.has(runId)) {
      const key = earlier.find(({ id }) => id === runId)?.key
      const review = key === undefined ? undefined : reviewRecordOf(db, key)?.review
      titles.set(runId, new Map((review?.findings ?? []).flatMap((f) => f.title ? [[f.findingId, f.title] as const] : [])))
    }
    return titles.get(runId)!.get(findingId)
  }
  return {
    since,
    findings: entries.map(({ track, run: raisedIn, head, status: _status, fingerprint: _print, reason: _reason, dismissalKind: _kind, ...finding }) => {
      const title = titleOf(raisedIn, finding.findingId)
      return { ...finding, track, ...(title ? { title } : {}), raisedBy: { id: raisedIn, head } }
    }),
  }
}

/**
 * The section a posted review ends with when its run resolves earlier
 * findings (resolvedFindings): `## Resolved since run <id>`, one line per
 * finding with the run that last raised it. Empty when there are none.
 * review.json and report.md never carry it: only the PR comment does.
 */
export function resolvedSection(db: Db, run: Run): string {
  const { since, findings } = resolvedFindings(db, run)
  if (!since || !findings.length) return ''
  // As the report renders them (report.ts): text on one line and escaped, a location in a code span, so nothing here starts a heading or a list.
  const plain = (text: string) => escapeInline(text, { collapse: true, trim: true })
  const line = (f: ResolvedFinding) => {
    const what = f.title ? `${plain(f.title)} (${plain(f.rule)})` : plain(f.rule)
    const where = f.path ? ` at ${codeSpan(`${f.path}:${f.startLine}`.replace(/\s+/g, ' ').trim())}` : ''
    return `- ${what}${where}, raised in run ${f.raisedBy.id}`
  }
  return [
    '',
    `## Resolved since run ${since.id}`,
    '',
    `${findings.length === 1 ? 'An earlier finding this run no longer raises' : 'Earlier findings this run no longer raises'}:`,
    '',
    ...findings.map(line),
    '',
  ].join('\n')
}

/** One run in a target's timeline. */
export interface TargetRun extends RunRef {
  seq: number
  level: string
  state: Run['state']
  incremental: boolean
  finishedAt: string | null
  /** Findings in its review, or recorded so far while it runs. */
  findings: number
  /** Whether it recorded finding statuses: false while it runs, and for a run that predates them. */
  tracked: boolean
}

/** One finding of a target, followed across its runs. */
export interface TargetFinding extends Snapshot {
  track: string
  fingerprint: string
  /**
   * Its latest status, as the next incremental run reads it (`ledger`): a
   * newer run raising it again reads as still there, whatever an earlier
   * decision was. `decision` keeps that decision.
   */
  status: Status
  /** New, still there, filed or unknown: what an incremental run revalidates. */
  open: boolean
  firstRaised: RunRef
  /** The newest run that raised it: the snapshot and `findingId` are that run's. */
  lastRaised: RunRef
  /** The run that resolved it, when its status is resolved. */
  resolvedBy?: RunRef
  /**
   * The reviewer's latest decision on it, the run it was recorded on and the
   * finding's ID there (where `finding reopen` undoes it), and who recorded
   * it when known.
   */
  decision?: { status: Decision; run: string; findingId: string; reason?: string; dismissalKind?: ReadDismissalKind; by?: DecisionOrigin }
  /**
   * Where a new decision goes (recordDecision): the newest finished run that
   * raised it and still has it, with its ID there. Null when none does, such as
   * a finding the reviewer decided on and then removed from every report. When
   * that run predates statuses, the decision shows in `decision` while it is
   * the stand-in run (status unknown), but a later run's status isn't changed
   * by it: the next incremental run doesn't read it either.
   */
  decideOn: { run: string; findingId: string } | null
}

/** One target's review: its runs and its findings, merged. */
export interface TargetView {
  /** The target key (target.ts). */
  target: string
  pr: number
  /** Its code-review runs, oldest first. QA runs look for no findings and aren't listed. */
  runs: TargetRun[]
  /** Each finding once, in the order they were first raised. Resolved ones stay, marked resolved. */
  findings: TargetFinding[]
}

/**
 * The merged view of one target (a PR, commit, range or uncommitted
 * snapshot, by its run number `pr`): its code-review runs as a timeline, and
 * each finding its finished runs raised, once, with its status and the runs
 * that first and last raised it. Built on the same status rows as `ledger`.
 * When no finished run recorded statuses, the newest one's findings stand in,
 * with status unknown. Runs that predate statuses before a tracked run show in
 * the timeline only: a track the first tracked run took over from one names
 * that earlier run as raising it.
 */
export function targetFindings(db: Db, repo: number, pr: number): TargetView {
  const all = runsOf(db, repo, pr).reverse()
  const reviews = all.filter(countsAsReview)
  const trackedKeys = new Set(allRows<{ key: number }>(db.prepare('SELECT key FROM runs WHERE repo = ? AND pr = ? AND findings_tracked_at IS NOT NULL'), repo, pr).map(({ key }) => key))
  const ref = (run: Run): RunRef => ({ id: run.id, head: run.head })
  const runs = reviews.map((run): TargetRun => ({
    ...ref(run), seq: run.seq, level: run.level, state: run.state, incremental: run.incremental, finishedAt: run.finishedAt,
    findings: runFindings(db, run.key).length, tracked: trackedKeys.has(run.key),
  }))
  const view = { target: targetKeyOf(db, repo, pr) ?? all[0]?.target ?? '', pr, runs }
  const finished = reviews.filter(({ state }) => state === 'finished')
  const byId = new Map(finished.map((run) => [run.id, run]))
  const recordable = new Map<string, Set<string>>()
  const canDecide = (run: Run, findingId: string) => {
    if (!recordable.has(run.id)) recordable.set(run.id, new Set([...findingsOf(db, run.key), ...runFindings(db, run.key)].map((f) => f.findingId)))
    return recordable.get(run.id)!.has(findingId)
  }
  if (!finished.some(({ key }) => trackedKeys.has(key))) {
    const last = finished.at(-1)
    // Decisions on a run that predates statuses have no track, so `ledger` never reads them; the stand-in run's own still show.
    return {
      ...view,
      findings: last ? runStatus(db, last).findings.map(({ status: _status, decision, reason, dismissalKind, decidedBy, ...f }) => ({
        ...f, track: f.findingId, fingerprint: fingerprint(f), status: 'unknown' as const, open: true,
        firstRaised: ref(last), lastRaised: ref(last),
        ...(decision ? { decision: { status: decision as Decision, run: last.id, findingId: f.findingId, ...(reason ? { reason } : {}), ...(dismissalKind ? { dismissalKind } : {}), ...(decidedBy ? { by: decidedBy } : {}) } } : {}),
        decideOn: { run: last.id, findingId: f.findingId },
      })) : [],
    }
  }
  // The newest finished run before `seq` that predates statuses: the baseline a first tracked run matched against.
  const untrackedBefore = (seq: number) => finished.filter((run) => run.seq < seq && !trackedKeys.has(run.key)).at(-1)
  const findings: TargetFinding[] = []
  const origin = decisionOrigins(db)
  for (const [track, rows] of tracksOf(statusRows(db, 'r.repo = ? AND r.pr = ?', repo, pr))) {
    const firstRun = byId.get(rows.first.run_id)
    if (!firstRun) continue
    // A track whose first row isn't new came from a run that predates statuses.
    const baseline = rows.first.kind === 'lifecycle' && rows.first.status !== 'new' ? untrackedBefore(firstRun.seq) : undefined
    const raising = [...(baseline ? [{ run: baseline, findingId: track }] : []), ...rows.raised.map((row) => ({ run: byId.get(row.run_id)!, findingId: row.finding_id }))]
    if (!raising.length) continue
    const last = rows.raised.at(-1) ?? rows.first
    const { latest, decision } = rows
    // Only a tracked run takes the decision: one on the untracked baseline would have no track, so `ledger` would never read it.
    const target = [...raising].reverse().find(({ run, findingId }) => trackedKeys.has(run.key) && canDecide(run, findingId))
    findings.push({
      ...fromRow(last), track, fingerprint: last.fingerprint, status: latest.status, open: OPEN.includes(latest.status),
      firstRaised: ref(raising[0].run), lastRaised: ref(raising.at(-1)!.run),
      ...(latest.status === 'resolved' ? { resolvedBy: ref(byId.get(latest.run_id)!) } : {}),
      ...(decision ? {
        decision: {
          status: decision.status as Decision, run: decision.run_id, findingId: decision.finding_id,
          ...(decision.reason ? { reason: decision.reason } : {}), ...(kindOf(decision) ? { dismissalKind: kindOf(decision)! } : {}),
          ...(origin(decision.run, decision.finding_id) ? { by: origin(decision.run, decision.finding_id)! } : {}),
        },
      } : {}),
      decideOn: target ? { run: target.run.id, findingId: target.findingId } : null,
    })
  }
  return { ...view, findings }
}

type Counts = {
  findings: number; filed: number; dismissed: number; resolved: number; unknown: number
  /** `dismissed`, split by why: `unknown` for dismissals recorded before kinds. */
  dismissedByKind: Record<ReadDismissalKind, number>
}
const zero = (): Counts => ({
  findings: 0, filed: 0, dismissed: 0, resolved: 0, unknown: 0,
  dismissedByKind: Object.fromEntries(READ_DISMISSAL_KINDS.map((k) => [k, 0])) as Record<ReadDismissalKind, number>,
})

/** One finding followed across the runs of a PR: its rule, models, latest decision and whether it is resolved now. */
export interface FindingTrack {
  rule: string
  models: string[]
  decision?: Decision
  dismissalKind?: ReadDismissalKind
  resolved: boolean
}

/**
 * The findings of the runs `filter` selects, once per PR: `tracks` from runs
 * with statuses, each at its latest decision and lifecycle status, and
 * `unknown` from code reviews that predate statuses (by fingerprint, left out
 * when a track already has the finding). `runs` counts the code reviews with
 * and without statuses. What findingStats and the overview (overview.ts) count.
 */
export function findingTracks(db: Db, filter: number | RunFilter) {
  const { where, params } = runFilterSql(typeof filter === 'number' ? { repo: filter } : filter)
  const tracks = new Map<string, FindingTrack>()
  for (const row of statusRows(db, where, ...params)) {
    const key = JSON.stringify([row.repo, row.pr, row.track])
    const track = tracks.get(key) ?? { rule: row.rule, models: [], resolved: false }
    track.rule = row.rule
    track.models = JSON.parse(row.models) as string[]
    if (row.kind === 'decision') {
      track.decision = row.status as Decision
      track.dismissalKind = kindOf(row)
    } else track.resolved = row.status === 'resolved'
    tracks.set(key, track)
  }
  const unknown = new Map<string, { rule: string; models: string[] }>()
  const untracked = allRows<{ key: number; repo: number; pr: number }>(db.prepare(
    `SELECT r.key, r.repo, r.pr FROM runs r WHERE ${where} AND r.findings_tracked_at IS NULL AND ${reviewHistorySql('r')} ORDER BY r.seq`,
  ), ...params)
  for (const row of untracked) {
    for (const finding of runFindings(db, row.key)) {
      if (tracks.has(JSON.stringify([row.repo, row.pr, finding.findingId]))) continue
      unknown.set(JSON.stringify([row.repo, row.pr, fingerprint(finding)]), { rule: finding.rule, models: finding.models })
    }
  }
  return {
    tracks: [...tracks.values()],
    unknown: [...unknown.values()],
    runs: {
      tracked: (db.prepare(`SELECT COUNT(*) AS n FROM runs r WHERE ${where} AND r.findings_tracked_at IS NOT NULL AND ${reviewHistorySql('r')}`).get(...params) as { n: number }).n,
      untracked: untracked.length,
    },
  }
}

/**
 * Precision inputs: per rule and per model, how many tracked findings were
 * filed, dismissed (by kind) or resolved. A finding counts once per PR, by its
 * latest decision and latest lifecycle status. Findings of runs that predate statuses
 * count as unknown. Counts, not a quality score.
 *
 * `filter` is a repository, or which finished runs to read (history.ts). With a
 * `since`, only statuses set by runs finished in that window count.
 */
export function findingStats(db: Db, filter: number | RunFilter) {
  const { tracks, unknown, runs } = findingTracks(db, filter)
  const byRule = new Map<string, Counts>()
  const byModel = new Map<string, Counts>()
  const count = (rule: string, models: string[], add: (c: Counts) => void) => {
    for (const [table, keys] of [[byRule, [rule]], [byModel, models.length ? models : ['unknown']]] as const) {
      for (const key of keys) {
        const counts = table.get(key) ?? zero()
        add(counts)
        table.set(key, counts)
      }
    }
  }
  for (const { rule, models, decision, dismissalKind, resolved } of tracks) {
    count(rule, models, (c) => {
      c.findings++
      if (decision) c[decision]++
      if (dismissalKind) c.dismissedByKind[dismissalKind]++
      if (resolved) c.resolved++
    })
  }
  for (const { rule, models } of unknown) count(rule, models, (c) => { c.unknown++ })
  const rows = (table: Map<string, Counts>, name: 'rule' | 'model') =>
    [...table].sort(([a], [b]) => a.localeCompare(b)).map(([key, counts]) => ({ [name]: key, ...counts }))
  return {
    schema: 1 as const,
    runs,
    byRule: rows(byRule, 'rule') as ({ rule: string } & Counts)[],
    byModel: rows(byModel, 'model') as ({ model: string } & Counts)[],
  }
}

/** One dismissal behind a suggested non-findings entry: the latest decision on its finding in that PR. */
export interface SuggestionDismissal {
  pr: number
  run: string
  findingId: string
  path: string | null
  kind: 'contradicted' | 'decided'
  reason: string | null
}

/** A non-findings entry suggested by the same point dismissed on two or more PRs. */
export interface NonFindingSuggestion {
  repository: string
  rule: string
  /** The normalized quote, or for a finding without a path, its normalized evidence. */
  quote: string | null
  evidence: string | null
  paths: string[]
  heading: string
  /** Ready to paste into `.reviewkit/org/non-findings.md`; parses cleanly with `nonFindingEntries`. */
  entry: string
  dismissals: SuggestionDismissal[]
}

/** Dismissal kinds that say a finding isn't a problem here: not-worth-it findings are valid, and untyped ones say nothing. */
const SUGGESTING: readonly ReadDismissalKind[] = ['contradicted', 'decided']
/** Longest quote or evidence a suggested heading carries. */
const HEADING_TEXT = 60

const short = (text: string) => text.length > HEADING_TEXT ? `${text.slice(0, HEADING_TEXT - 1).trimEnd()}…` : text

/** A one-line heading naming what isn't a problem: the rule and a short quote. Trailing `#`s would read as a closing sequence. */
function suggestedHeading(rule: string, text: string): string {
  const quote = short(text)
  const named = quote.includes('`') ? quote : `\`${quote}\``
  return normalizeText(`${normalizeText(rule)}: ${named}`).replace(/[\s#]+$/, '')
}

const prList = (prs: number[]) => {
  const named = prs.map((pr) => `#${pr}`)
  return named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0]
}

/**
 * Entries to suggest for the project's non-findings list (#71): the same
 * point dismissed as contradicted or decided on two or more PRs of one
 * repository. Points match by rule and whitespace-normalized quote (rule and
 * evidence for a finding without a path), so one idiom dismissed in different
 * files groups. The scope finding never does. Per PR, a finding counts by its
 * latest decision only, so a later filing withdraws its dismissal.
 *
 * `filter` is as for findingStats. `headings` are the entries the project's
 * file already has: a suggestion with one of those headings is left out.
 * `pending` also counts that run's decisions before it finishes, as `finding
 * dismiss` does at finish. ReviewKit never writes the file itself.
 */
export function nonFindingSuggestions(
  db: Db, filter: number | RunFilter, { headings = [], pending }: { headings?: string[]; pending?: Run } = {},
): NonFindingSuggestion[] {
  const { where, params } = runFilterSql(typeof filter === 'number' ? { repo: filter } : filter)
  const rows = allRows<StatusRow & { repository: string }>(db.prepare(`
    SELECT s.*, r.id AS run_id, r.pr, r.repo, p.key AS repository FROM finding_status s JOIN runs r ON r.key = s.run JOIN repos p ON p.id = r.repo
    WHERE s.kind = 'decision' AND r.pr > 0 AND ((${where} AND s.track IS NOT NULL) OR r.key = ?)
    ORDER BY r.seq, s.id
  `), ...params, pending?.key ?? -1)
  // Before finish a decision has no track yet; its finding ID stands in.
  const latest = new Map<string, StatusRow & { repository: string }>()
  for (const row of rows) latest.set(JSON.stringify([row.repo, row.pr, row.track ?? row.finding_id]), row)
  const groups = new Map<string, (StatusRow & { repository: string })[]>()
  for (const row of latest.values()) {
    if (row.rule === SCOPE_RULE || !SUGGESTING.includes(kindOf(row)!)) continue
    const key = JSON.stringify([row.repo, row.rule, row.path === null, normalizeText(row.path === null ? row.evidence ?? '' : row.quote ?? '')])
    groups.set(key, [...groups.get(key) ?? [], row])
  }
  const existing = new Set(headings.map(normalizeText))
  const suggestions: NonFindingSuggestion[] = []
  // Quotes cut to the same text would share a heading, which the file refuses: number the later ones.
  const used = new Map<string, number>()
  for (const group of groups.values()) {
    const prs = [...new Set(group.map(({ pr }) => pr))].sort((a, b) => a - b)
    if (prs.length < 2) continue
    const [first] = group
    const coded = first.path !== null
    const text = normalizeText(coded ? first.quote ?? '' : first.evidence ?? '')
    const base = suggestedHeading(first.rule, text)
    const seen = (used.get(JSON.stringify([first.repo, base])) ?? 0) + 1
    used.set(JSON.stringify([first.repo, base]), seen)
    const heading = seen > 1 ? `${base} (${seen})` : base
    if (existing.has(heading)) continue
    const dismissals = group
      .map((row): SuggestionDismissal => ({
        pr: row.pr, run: row.run_id, findingId: row.finding_id, path: row.path, kind: row.dismissal_kind as SuggestionDismissal['kind'],
        reason: row.reason ? normalizeText(row.reason) : null,
      }))
      .sort((a, b) => a.pr - b.pr || a.run.localeCompare(b.run, undefined, { numeric: true }) || a.findingId.localeCompare(b.findingId))
    const paths = [...new Set(group.flatMap(({ path }) => path === null ? [] : [path]))].sort()
    const lines = [...new Set(dismissals.map(({ pr, kind, reason }) => `- #${pr} (${kind})${reason ? `: ${reason}` : ''}`))]
    const entry = [
      `## ${heading}`,
      `Dismissed as not a problem on PRs ${prList(prs)}${paths.length ? ` (${paths.join(', ')})` : ''}:`,
      ...lines,
    ].join('\n')
    suggestions.push({
      repository: first.repository, rule: first.rule, quote: coded ? text : null, evidence: coded ? null : text, paths, heading, entry, dismissals,
    })
  }
  return suggestions.sort((a, b) => a.repository.localeCompare(b.repository) || a.heading.localeCompare(b.heading))
}
