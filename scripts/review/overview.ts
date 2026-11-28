/**
 * One repository's reviews at a glance, for the TUI's Usage screen (#154,
 * #167), in two reads. Both read only what the state database stores, never
 * host logs.
 *
 * repoOverview: the tokens its finished runs used by level and stage, its runs
 * by outcome, and what became of its findings. One pass over the repository's
 * runs and one over the finding statuses, plus, through findingTracks, each
 * finished run from before statuses read on its own (its findings are parsed
 * to count them as unknown). Read when the screen opens.
 *
 * repoAnalytics: the stage yield, rule and model outcomes, stage failures and
 * skips, and Lite's routing and misses, from the stats export of every finished
 * run (without its non-findings suggestions, which the screen doesn't show).
 * That describes each run, so it costs several times repoOverview: around half
 * a second at 1,000 runs. The screen reads it once, when one of its tabs is
 * first shown.
 *
 * The numbers are the ones `reviewkit status --verbose` and `--json` print,
 * from the same sources:
 *
 *   tokens     each finished run's saved usage record (usage_collections), summed by level and stage
 *   runs       every run's state and disposition, read as runOutcome reads them (run-records.ts)
 *   findings   findingTracks (lifecycle.ts), the tracks findingStats counts per rule and model
 *   yield, outcomes, stages, lite
 *              statsExport (stats-export.ts) of the repository's finished runs: its
 *              stageYield, findingOutcomes and lite blocks, and stageOutcomes of its runs
 *
 * A measurement never recorded is counted apart (unmeasured runs, unknown
 * findings), never as zero.
 */
import { findingTracks, READ_DISMISSAL_KINDS, type ReadDismissalKind } from './lifecycle'
import { reviewHistorySql } from './profiles'
import { byStage } from './stage-yield'
import { allRows, type Db } from './db'
import { runOutcome, type Disposition } from './run-records'
import { addTokens, inputOf, noTokens, type Tokens } from './logs'
import type { UsageCollection } from './usage'
import { stageOutcomes, statsExport, type StageOutcome, type StatsExport } from './stats-export'
import type { StageYield } from './stage-yield'
import type { LiteStats } from './lite-misses'

/** What some calls used. */
export interface TokenCount {
  calls: number
  /** By category: full-price input, cache writes, cache reads, output. */
  tokens: Tokens
  /** Everything the model read: input plus cache writes and reads (`inputOf`), what the stats export's stage yield counts. */
  inputTokens: number
}

export interface LevelTokens {
  level: string
  /** Finished runs at this level with a usage record, and without one (left out of the counts). */
  runs: { measured: number; unmeasured: number }
  total: TokenCount
  /** Usage stages (attribution.ts) in workflow order; only stages that used tokens. */
  stages: ({ stage: string } & TokenCount)[]
}

/** Runs by how they stand now. `total` is the sum of the other top-level counts. */
export interface RunCounts {
  total: number
  finished: number
  /** Still going: the reviewer is working on it, or it waits on someone. */
  active: number
  /** Still preparing its workspace. */
  preparing: number
  /** Stopped and resumable, by disposition. An active headless run whose lease ran out counts here. */
  interrupted: { total: number; failed: number; interrupted: number; unknown: number }
  /** Stopped for good, by disposition. `unknown`: abandoned before dispositions were recorded. */
  abandoned: { total: number; cancelled: number; replaced: number; setupFailed: number; stale: number; unknown: number }
}

/**
 * Findings once per PR, as findingStats counts them, totalled over rules.
 * `filed` and `dismissed` exclude each other (the latest decision), but
 * `resolved` overlaps both: a filed finding can be fixed later. So they don't
 * sum to `tracked`. `open` is exclusive: no decision and not resolved.
 */
export interface FindingCounts {
  /** Code reviews with finding statuses, and older ones without (their findings are `unknown`). */
  runs: { tracked: number; untracked: number }
  /** `tracked` plus `unknown`. */
  total: number
  /** Findings followed by statuses. */
  tracked: number
  filed: number
  dismissed: number
  /** `dismissed` split by kind; `unknown` for dismissals recorded before kinds. */
  dismissedByKind: Record<ReadDismissalKind, number>
  resolved: number
  /** Neither filed, dismissed nor resolved yet. */
  open: number
  /** Findings of runs that predate statuses: what became of them isn't known. */
  unknown: number
}

export interface RepoOverview {
  /** The repository's key (repo.ts), e.g. `github.com/owner/name`. */
  repository: string
  runs: {
    /** Every run of the repository, QA runs included. */
    total: RunCounts
    /** By level, sorted by name as `status --verbose` lists them. */
    levels: { level: string; runs: RunCounts }[]
    /** Runs that aren't code reviews (QA runs), already counted above. */
    notReviews: number
  }
  /**
   * Tokens of finished runs, QA runs included, as `status --verbose` counts
   * them. Usage saved for runs that never finished (abandoned, interrupted,
   * active) is left out, as it is from the status summary and its export.
   */
  tokens: {
    runs: { measured: number; unmeasured: number }
    total: TokenCount
    /** Usage per stage over every level. */
    stages: ({ stage: string } & TokenCount)[]
    levels: LevelTokens[]
  }
  findings: FindingCounts
}

/** What `status --verbose` and `--json` count beyond the overview, from the stats export. */
export interface RepoAnalytics {
  /** Accepted findings per 1k input tokens by level and stage: the export's `stageYield` (stage-yield.ts). */
  yield: StageYield
  /** Filed, dismissed (by kind) and resolved per rule and per source model: the export's `findingOutcomes` (findingStats). */
  outcomes: StatsExport['findingOutcomes']
  /** Each stage's final state over the finished reviews (stageOutcomes), and how many reviews that is. */
  stages: { reviews: number; rows: StageOutcome[] }
  /** Routing and what Lite missed: the export's `lite` (lite-misses.ts). */
  lite: LiteStats
}

const noRuns = (): RunCounts => ({
  total: 0, finished: 0, active: 0, preparing: 0,
  interrupted: { total: 0, failed: 0, interrupted: 0, unknown: 0 },
  abandoned: { total: 0, cancelled: 0, replaced: 0, setupFailed: 0, stale: 0, unknown: 0 },
})

function countRun(counts: RunCounts, state: string, disposition: Disposition | undefined): void {
  counts.total++
  if (state === 'finished' || state === 'active' || state === 'preparing') counts[state]++
  else if (state === 'interrupted') {
    counts.interrupted.total++
    counts.interrupted[disposition === 'failed' || disposition === 'interrupted' ? disposition : 'unknown']++
  } else {
    // Abandoned, or a state this version doesn't know: stopped for good.
    counts.abandoned.total++
    const kind = disposition === 'cancelled' || disposition === 'replaced' || disposition === 'stale' ? disposition : disposition === 'setup failed' ? 'setupFailed' : 'unknown'
    counts.abandoned[kind]++
  }
}

const noCount = (): TokenCount => ({ calls: 0, tokens: noTokens(), inputTokens: 0 })
function addCount(count: TokenCount, calls: number, tokens: Tokens): void {
  count.calls += calls
  addTokens(count.tokens, tokens)
  count.inputTokens = inputOf(count.tokens)
}

interface Row {
  level: string
  state: string
  disposition: Disposition | null
  headless_lease_until: number | null
  review: number
  record: string | null
}

/** One repository's runs, tokens and findings, counted over all its reviews. `repo` is its id in the state database (`openRepoDb`). */
export function repoOverview(db: Db, repo: number): RepoOverview {
  const repository = (db.prepare('SELECT key FROM repos WHERE id = ?').get(repo) as { key: string } | undefined)?.key
  if (repository === undefined) throw new Error(`no repository ${repo} in the state database`)
  const rows = allRows<Row>(db.prepare(`
    SELECT r.level, r.state, r.disposition, r.headless_lease_until, ${reviewHistorySql('r')} AS review,
      CASE WHEN r.state = 'finished' THEN c.record END AS record
    FROM runs r LEFT JOIN usage_collections c ON c.run = r.key WHERE r.repo = ?
  `), repo)

  const total = noRuns()
  const runLevels = new Map<string, RunCounts>()
  let notReviews = 0
  const tokens: RepoOverview['tokens'] = { runs: { measured: 0, unmeasured: 0 }, total: noCount(), stages: [], levels: [] }
  const allStages = new Map<string, TokenCount>()
  const tokenLevels = new Map<string, { runs: LevelTokens['runs']; total: TokenCount; stages: Map<string, TokenCount> }>()
  for (const row of rows) {
    const { state, disposition } = runOutcome({
      state: row.state as Parameters<typeof runOutcome>[0]['state'],
      disposition: row.disposition ?? undefined,
      headlessLeaseUntil: row.headless_lease_until ?? undefined,
    })
    countRun(total, state, disposition)
    const atLevel = runLevels.get(row.level) ?? noRuns()
    countRun(atLevel, state, disposition)
    runLevels.set(row.level, atLevel)
    if (!row.review) notReviews++
    if (state !== 'finished') continue

    // The same guard as usageCollectionOf: a record of this schema with a summary.
    const record = row.record === null ? undefined : JSON.parse(row.record) as UsageCollection
    const summary = record?.schema === 1 ? record.summary : null
    const sums = tokenLevels.get(row.level) ?? { runs: { measured: 0, unmeasured: 0 }, total: noCount(), stages: new Map<string, TokenCount>() }
    tokenLevels.set(row.level, sums)
    if (!summary) {
      sums.runs.unmeasured++
      tokens.runs.unmeasured++
      continue
    }
    sums.runs.measured++
    tokens.runs.measured++
    for (const usage of summary.rows) {
      for (const [stages, stage] of [[sums.stages, usage.stage], [allStages, usage.stage]] as const) {
        const count = stages.get(stage) ?? noCount()
        addCount(count, usage.calls, usage.tokens)
        stages.set(stage, count)
      }
      addCount(sums.total, usage.calls, usage.tokens)
      addCount(tokens.total, usage.calls, usage.tokens)
    }
  }
  const stageList = (stages: Map<string, TokenCount>) => [...stages].sort(([a], [b]) => byStage(a, b)).map(([stage, count]) => ({ stage, ...count }))
  tokens.stages = stageList(allStages)
  tokens.levels = [...tokenLevels].sort(([a], [b]) => a.localeCompare(b)).map(([level, { runs, total: sum, stages }]) => ({
    level, runs, total: sum, stages: stageList(stages),
  }))

  const { tracks, unknown, runs: findingRuns } = findingTracks(db, repo)
  const findings: FindingCounts = {
    runs: findingRuns, total: tracks.length + unknown.length, tracked: tracks.length,
    filed: 0, dismissed: 0, dismissedByKind: Object.fromEntries(READ_DISMISSAL_KINDS.map((kind) => [kind, 0])) as Record<ReadDismissalKind, number>,
    resolved: 0, open: 0, unknown: unknown.length,
  }
  for (const { decision, dismissalKind, resolved } of tracks) {
    if (decision) findings[decision]++
    if (dismissalKind) findings.dismissedByKind[dismissalKind]++
    if (resolved) findings.resolved++
    if (!decision && !resolved) findings.open++
  }

  return {
    repository,
    runs: { total, levels: [...runLevels].sort(([a], [b]) => a.localeCompare(b)).map(([level, runs]) => ({ level, runs })), notReviews },
    tokens,
    findings,
  }
}

/** The stats export's yield, rule and model outcomes, stage states and Lite block for one repository: what `status --verbose` and `--json` print. */
export function repoAnalytics(db: Db, repo: number): RepoAnalytics {
  const doc = statsExport(db, { repo }, { suggestions: false })
  return {
    yield: doc.stageYield!,
    outcomes: doc.findingOutcomes,
    stages: { reviews: doc.runs.length, rows: stageOutcomes(doc.runs) },
    lite: doc.lite!,
  }
}
