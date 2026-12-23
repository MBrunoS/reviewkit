/**
 * What finished runs leave behind and what is read back from them: token
 * usage and the history estimates learn from, `run start`'s estimates, the
 * finished runs that statistics and reports filter (`runFilterSql`), and
 * retention, deletion and purge.
 */
import { levelTraits, reviewHistorySql } from './profiles'
import { isReviewLevel, type UsageSample } from './depth'
import type { ReviewEstimate, StageSample } from './estimate'
import type { UsageCollection } from './usage'
import { allRows, transaction, type Db } from './db'
import { toRun, type Run, type RunConfig, type RunRow } from './run-records'

/**
 * The finished run a `--since-last` run builds on: the PR's newest finished
 * run. A headless run finished without a person's confirmation (its final
 * review keeps `mode: headless`, #158) is no baseline: no one confirmed it.
 * The caller checks that its merge base still matches and its head is an
 * ancestor of the new head.
 */
export function lastFinished(db: Db, repo: number, pr: number): Run | undefined {
  const row = db.prepare(`SELECT * FROM runs WHERE repo = ? AND pr = ? AND state = 'finished' AND ${reviewHistorySql()} AND ${confirmedSql()} ORDER BY seq DESC LIMIT 1`).get(repo, pr) as RunRow | undefined
  return row && toRun(row)
}

/**
 * SQL true for a run that is not an unconfirmed headless draft: a headless run
 * finished without a person's confirmation keeps `mode: headless` in its final
 * review (#158). Such a run is no baseline and its finding statuses feed no
 * ledger, since no one confirmed what it found or missed. Before #158 a
 * headless run finished only once a person confirmed it: one without a stored
 * review counts as confirmed. `alias` names the runs table.
 */
export function confirmedSql(alias = 'runs'): string {
  return `NOT (${alias}.mode = 'headless' AND json_extract((SELECT record FROM review_records WHERE run = ${alias}.key), '$.review.mode') IS 'headless')`
}

/** Whether a finished run is a headless draft no person confirmed (confirmedSql). */
export function unconfirmedDraft(db: Db, key: number): boolean {
  return !db.prepare(`SELECT 1 FROM runs WHERE key = ? AND ${confirmedSql()}`).get(key)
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
        !isReviewLevel(row.level) || !Number.isFinite(config.diffBytes)) continue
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
