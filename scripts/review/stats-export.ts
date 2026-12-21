/**
 * The stats export: finished reviews as one versioned document, and as flat
 * CSV tables for spreadsheets. Unlike the state database, the document is a
 * public contract: spec/stats.schema.json and docs/measuring.md.
 *
 *   statsExport(db, filter)   the document (version 1), for `status --json` and the TUI's Usage screen
 *   statsCsv(doc, kind)       one table of it: runs, stages or findings
 *   statsSummary(doc)         the short text `reviewkit status --verbose` prints
 *   stageOutcomes(runs)       each stage's final state, for `status --verbose` and the Usage screen
 *
 * Reads only what is stored. A measurement that was never recorded is null in
 * the document and an empty CSV cell, never zero.
 */
import Ajv, { type ValidateFunction } from 'ajv'
import versionInfo from '../../package.json'
import schema from '../../spec/stats.schema.json'
import type { Review } from './check-review'
import { predatesFinish, reviewTiming } from './compare'
import { ORG_NON_FINDINGS_PATH } from './config'
import { fastApprovalInput, fastApprovalLine } from './fast-approval'
import { CATEGORIES, findingsOf, type Finding } from './findings'
import {
  findingStats, nonFindingSuggestions, runStatus, runTracks, withdrawnFindings,
  type Decision, type Lifecycle, type NonFindingSuggestion, type ReadDismissalKind, type Status,
} from './lifecycle'
import { LEVELS } from './depth'
import { levelHasStage, levelTraits } from './profiles'
import { findingsOnCovered, liteStats, liteSuggestion, type LiteStats, type RouteRecord } from './lite-misses'
import { SCOPE_RULE, type Scope } from './scope'
import { stageYield, type StageYield } from './stage-yield'
import { STAGES as WORKFLOW } from './runs'
import { SKIP_KINDS, skipKind, type SkipKind } from './skip-reasons'
import { stageOutputsOf, type StageOutputs } from './stage-outputs'
import { runTimings, spansOf, sumKnown, type RunTimings } from './timings'
import type { Db } from './db'
import { getRun, publicRunConfig, reviewRecordOf, stagesOf, type Run, type RunConfig } from './run-records'
import { finishedRunsWhere, runEstimateOf, usageCollectionOf, type RunFilter } from './history'
import { addTokens, inputOf, noTokens, type Tokens } from './logs'
import type { UsageRow } from './attribution'

export const STATS_VERSION = 1

export interface StatsFilters {
  /** ISO timestamp: runs finished at or after it. */
  since: string | null
  pr: number | null
  allRepos: boolean
}

export interface StageUsage {
  calls: number
  tokens: Tokens
}

export interface StatsStage {
  stage: string
  state: string
  reason: string | null
  /** The model recorded when the stage was marked done. */
  model: string | null
  startedAt: string | null
  endedAt: string | null
  elapsedMs: number | null
  /**
   * The stage's recorded attempts (timings.ts, #152), retries and failures
   * included, and their time summed; null for runs before attempts were
   * recorded. Added after version 1 shipped, so older documents may lack them.
   */
  attempts?: number | null
  attemptsMs?: number | null
  /** Script work recorded under the stage (submit's render and checks, closeout's usage under finish); null when none was recorded. Added after version 1 shipped (#152). */
  scriptMs?: number | null
}

export interface StatsFinding {
  findingId: string
  category: string
  risk: string
  rule: string
  path: string | null
  startLine: number | null
  endLine: number | null
  quote: string | null
  verification: 'confirmed' | 'disputed' | null
  /** Models that raised the finding, when attributed. */
  models: string[]
  status: Status
  decision: Decision | null
  reason: string | null
  /**
   * Why it was dismissed: contradicted, decided, not-worth-it, or unknown for
   * a dismissal recorded before kinds. Null unless the decision is dismissed.
   * Added after version 1 shipped, so older documents may lack it.
   */
  dismissalKind?: ReadDismissalKind | null
  /**
   * The lifecycle track: the ID the finding had in the first run of the PR
   * that raised it, the same in every run that raises it again. Null when the
   * run predates statuses. Added after version 1 shipped, so older documents
   * may lack it.
   */
  track?: string | null
  /**
   * The stages that raised the finding (FINDING_STAGES, or `setup` for the
   * scope finding). Empty when the review did not record them. Added after
   * version 1 shipped, so older documents may lack it.
   */
  stages?: string[]
}

export interface StatsRun {
  repository: string
  id: string
  /** Null for a commit, range, stack or uncommitted review. */
  pr: number | null
  /** The target key (target.ts). Absent from exports made before targets. */
  target?: string
  base: string
  mergeBase: string
  head: string
  level: string
  mode: 'interactive' | 'headless'
  incremental: boolean
  previous: string | null
  /** Expected paths and changed paths outside them; null when not stated or not recorded. */
  scope: Scope | null
  /** ReviewKit version that ran the review, when known. */
  version: string | null
  /** Settings captured at run start; null for runs that predate them. */
  settings: Omit<RunConfig, 'project'> | null
  startedAt: string
  finishedAt: string | null
  timing: Omit<ReturnType<typeof reviewTiming>, 'stages'>
  stages: StatsStage[]
  /** The saved usage record; null when none was recorded. */
  usage: {
    collectedAt: string
    phase: 'draft' | 'closeout' | null
    sessions: { claude: number; codex: number }
    total: StageUsage
    rows: UsageRow[]
  } | null
  /** Why usage is missing or incomplete, in words. */
  gaps: string[]
  /** The estimate made at run start (estimate.ts); null for runs started before estimates were stored. */
  estimate: {
    madeAt: string
    basis: 'stages' | 'fallback' | 'total'
    inputTokens: number
    samples: number
    /** By token category; null unless every stage had history. */
    tokens: Tokens | null
  } | null
  /** Null for older reviews kept only as Markdown. */
  findings: {
    total: number
    byCategory: Record<(typeof CATEGORIES)[number], number>
    items: StatsFinding[]
  } | null
  /** What this run recorded about findings; null when the run predates statuses. */
  outcomes: { new: number; stillThere: number; resolved: number; filed: number; dismissed: number } | null
  /**
   * The findings this run resolved, with their tracks. Null when the run
   * predates statuses. Added after version 1 shipped, so older documents may
   * lack it.
   */
  resolvedFindings?: { findingId: string; track: string; rule: string }[] | null
  /**
   * Findings the run raised that its final review left out: the reviewer filed
   * or dismissed them at finish, then removed them from the report. The
   * lifecycle records them as raised by this run, so `outcomes`, the finding
   * outcomes and the stage yield count them; `findings` stays the final
   * review's. Their stages went with the replaced review, so `stages` is
   * empty. Null when the run predates statuses. Added after version 1
   * shipped, so older documents may lack it.
   */
  withdrawnFindings?: WithdrawnFinding[] | null
  /**
   * How the level was chosen: automatic routing or an override, with what
   * routing would have picked. Null for runs started before it was recorded.
   * Added after version 1 shipped, so older documents may lack it.
   */
  routing?: RouteRecord | null
  /**
   * A Lite run's report line when it suggested a deeper level, else null.
   * Added after version 1 shipped, so older documents may lack it.
   */
  liteSuggestion?: string | null
  /** The recorded verdict for an eligible Lite run. Older exports may omit this. */
  fastApproval?: 'ready' | 'closer-look' | null
  /**
   * The Lite run this full, deeper run followed, and this run's findings on
   * lines that Lite's diff covered. Null when it followed none. Added after
   * version 1 shipped, so older documents may lack it.
   */
  escalates?: StatsEscalation | null
  /**
   * What plan and audit produced, counted from their outputs when each was
   * done (stage-outputs.ts, #149). Empty for runs before it was recorded.
   * Added after version 1 shipped, so older documents may lack it.
   */
  stageOutputs?: StageOutputs
  /**
   * Where the run's time went (timings.ts, #152): setup with its steps, the
   * revert check with its passes, mutation, prepare, every stage attempt,
   * script work and headless sessions. Null for runs before it was recorded.
   * Added after version 1 shipped, so older documents may lack it.
   */
  timings?: RunTimings | null
}

export interface StatsEscalation {
  /** The Lite run's id. */
  run: string
  /** Whether this run reviewed the Lite run's head, rather than a head that adds commits to it. */
  sameHead: boolean
  /** The Lite report's suggestion to use a deeper level, else null. */
  liteSuggestion: string | null
  /** This run's findings on lines Lite covered, by category. */
  onCovered: Record<(typeof CATEGORIES)[number], number>
  /** Blockers and Should fixes among them: what Lite missed. */
  misses: number
  /** Misses on lines covered by ready Lite runs, when this run escalated any. */
  readyMisses?: number
}

export interface WithdrawnFinding {
  findingId: string
  track: string
  rule: string
  status: Lifecycle
  decision: Decision | null
  reason: string | null
  /** As in StatsFinding. Added after version 1 shipped, so older documents may lack it. */
  dismissalKind?: ReadDismissalKind | null
  models: string[]
  stages: string[]
}

type Outcomes = ReturnType<typeof findingStats>

export interface StatsExport {
  version: typeof STATS_VERSION
  generatedAt: string
  generatedBy: { tool: 'reviewkit'; version: string }
  filters: StatsFilters
  repositories: string[]
  runs: StatsRun[]
  /**
   * Filed, dismissed and resolved per rule and per model (docs/the-report.md).
   * Each row's `dismissedByKind` splits `dismissed` by kind; added after
   * version 1 shipped, so older documents may lack it.
   */
  findingOutcomes: Omit<Outcomes, 'schema'>
  /**
   * Findings, outcomes and input tokens per level and stage (stage-yield.ts).
   * Added after version 1 shipped, so older documents may lack it.
   */
  stageYield?: StageYield
  /**
   * Entries to suggest for the project's non-findings list: the same point
   * dismissed as contradicted or decided on two or more PRs (docs/the-report.md).
   * Added after version 1 shipped, so older documents may lack it.
   */
  nonFindingSuggestions?: NonFindingSuggestion[]
  /**
   * Routing and what Lite missed (lite-misses.ts): runs by level, routed and
   * overridden apart, Lite runs followed by a deeper run, and that run's
   * findings on lines Lite covered. Added after version 1 shipped, so older
   * documents may lack it.
   */
  lite?: LiteStats
}

type ReviewFinding = Review['findings'][number]

function findingItems(db: Db, run: Parameters<typeof runStatus>[1], review: Review | undefined, tracks: Map<string, string>): StatsRun['findings'] {
  const recorded: (ReviewFinding | Finding)[] = review?.findings ?? findingsOf(db, run.key)
  // Older reviews kept only as Markdown have no structured findings.
  const record = reviewRecordOf(db, run.key)
  if (!review && !recorded.length && record && 'markdown' in record && record.markdown !== undefined) return null
  const status = new Map(runStatus(db, run).findings.map((f) => [f.findingId, f]))
  const items = recorded.map((finding): StatsFinding => {
    const known = status.get(finding.findingId)
    const code = 'path' in finding && finding.path ? finding : undefined
    return {
      findingId: finding.findingId,
      category: finding.category,
      risk: finding.risk,
      rule: finding.rule,
      path: code?.path ?? null,
      startLine: code?.startLine ?? null,
      endLine: code?.endLine ?? null,
      quote: code?.quote ?? null,
      verification: ('verification' in finding && finding.verification?.outcome) || null,
      models: known?.models ?? [],
      status: known?.status ?? 'unknown',
      decision: (known?.decision as Decision | null | undefined) ?? null,
      reason: known?.reason ?? null,
      dismissalKind: known?.dismissalKind ?? null,
      track: tracks.get(finding.findingId) ?? null,
      stages: finding.rule === SCOPE_RULE ? ['setup'] : 'sourceStages' in finding && finding.sourceStages ? [...finding.sourceStages] : [],
    }
  })
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<(typeof CATEGORIES)[number], number>
  for (const { category } of items) if (Object.hasOwn(byCategory, category)) byCategory[category as keyof typeof byCategory]++
  return { total: items.length, byCategory, items }
}

/** Every token a call used: what the model read, cached or not, and what it wrote. */
export const allTokens = (t: Tokens) => inputOf(t) + t.output

function describe(db: Db, run: ReturnType<typeof finishedRunsWhere>[number]): StatsRun {
  const stages = stagesOf(db, run.key)
  const recorded = spansOf(db, run.key)
  const timings = runTimings(recorded)
  const { stages: spans, ...timing } = reviewTiming(stages, recorded)
  const elapsed = new Map(spans.map(({ stage, elapsedMs }) => [stage, elapsedMs]))
  const collection = usageCollectionOf(db, run.key)
  const gaps = collection
    ? [...collection.gaps, ...(predatesFinish(run, collection, stages) ? ['Saved usage was collected before closeout.'] : [])]
    : ['No usage was recorded for this run.']
  const summary = collection?.summary
  const review = reviewRecordOf(db, run.key)?.review
  const status = runStatus(db, run)
  const estimate = runEstimateOf(db, run.key)
  const lifecycle = runTracks(db, run)
  const withdrawn: WithdrawnFinding[] = status.tracked
    ? withdrawnFindings(db, run).map(({ findingId, track, rule, status: lifecycleStatus, decision, reason, dismissalKind, models }) => ({
        findingId, track, rule, status: lifecycleStatus, decision, reason: reason ?? null, dismissalKind: dismissalKind ?? null, models, stages: [],
      }))
    : []
  const all = [...status.findings, ...withdrawn]
  const findings = findingItems(db, run, review, lifecycle.tracks)
  const suggestionOf = (saved: Run) => {
    const stored = reviewRecordOf(db, saved.key)
    const fastApproval = fastApprovalInput(saved) ? stored?.review?.verdict.fastApproval : undefined
    if (fastApproval) return liteSuggestion(fastApprovalLine(fastApproval))
    return liteSuggestion(stored && 'prose' in stored ? stored.prose.header : undefined)
  }
  const fastApproval = fastApprovalInput(run)
    ? review?.verdict.fastApproval?.outcome ?? null
    : null
  const up = run.config?.escalates
  const escalates: StatsEscalation | null = up
    ? {
        run: up.run, sameHead: up.head === run.head,
        liteSuggestion: (() => {
          const lite = getRun(db, run.repo, up.run)
          return lite ? suggestionOf(lite) : null
        })(),
        ...findingsOnCovered(up.covered, findings?.items ?? []),
        ...(up.readyCovered === undefined ? {} : { readyMisses: findingsOnCovered(up.readyCovered, findings?.items ?? []).misses }),
      }
    : null
  const decided = (decision: Decision) => all.filter((f) => f.decision === decision).length
  return {
    repository: run.repository,
    id: run.id, pr: run.pr > 0 ? run.pr : null, target: run.target, base: run.base, mergeBase: run.mergeBase, head: run.head,
    level: run.level, mode: run.mode, incremental: run.incremental, previous: run.previous,
    scope: run.scope ?? null,
    version: run.config?.version ?? review?.verdict.producedBy.version ?? null,
    settings: publicRunConfig(run.config),
    startedAt: run.createdAt, finishedAt: run.finishedAt,
    timing,
    stages: stages.map(({ stage, state, reason, model, startedAt, endedAt }) => {
      const attempts = timings?.attempts.filter((a) => a.stage === stage)
      const scripts = timings?.scripts.filter((s) => s.stage === stage) ?? []
      return {
        stage, state, reason: reason ?? null, model, startedAt, endedAt, elapsedMs: elapsed.get(stage) ?? null,
        attempts: attempts?.length || null, attemptsMs: attempts?.length ? sumKnown(attempts.map((a) => a.elapsedMs)) : null,
        scriptMs: sumKnown(scripts.map((s) => s.elapsedMs)),
      }
    }),
    usage: summary && collection
      ? {
          collectedAt: collection.collectedAt, phase: collection.phase ?? null, sessions: summary.sessions,
          total: { calls: summary.total.calls, tokens: summary.total.tokens }, rows: summary.rows,
        }
      : null,
    gaps,
    estimate: estimate ? { madeAt: estimate.madeAt, basis: estimate.basis, inputTokens: estimate.inputTokens, samples: estimate.samples, tokens: estimate.tokens } : null,
    findings,
    outcomes: status.tracked
      ? {
          new: all.filter((f) => f.status === 'new').length,
          stillThere: all.filter((f) => f.status === 'still there').length,
          resolved: status.resolved.length,
          filed: decided('filed'),
          dismissed: decided('dismissed'),
        }
      : null,
    resolvedFindings: status.tracked ? lifecycle.resolved : null,
    withdrawnFindings: status.tracked ? withdrawn : null,
    routing: run.config?.routing ?? null,
    liteSuggestion: levelTraits(run.level).recordsCoverage ? suggestionOf(run) : null,
    fastApproval,
    escalates,
    stageOutputs: stageOutputsOf(db, run.key),
    timings,
  }
}

/**
 * The export document for the finished runs `filter` selects, oldest first.
 * `filter.repo` absent means every repository in the database.
 * `nonFindingHeadings` are the entries the project's non-findings file already
 * has, so they aren't suggested again. `suggestions: false` leaves the
 * suggestions out (the TUI's Usage screen doesn't show them, and they cost a
 * pass over every dismissal); the default, for `status`, includes them.
 */
export function statsExport(db: Db, filter: RunFilter, { nonFindingHeadings, suggestions = true }: { nonFindingHeadings?: string[]; suggestions?: boolean } = {}): StatsExport {
  const runs = finishedRunsWhere(db, filter).map((run) => describe(db, run))
  const { schema: _schema, ...findingOutcomes } = findingStats(db, filter)
  const repositories = filter.repo === undefined
    ? [...new Set(runs.map(({ repository }) => repository))].sort()
    : [(db.prepare('SELECT key FROM repos WHERE id = ?').get(filter.repo) as { key: string }).key]
  return {
    version: STATS_VERSION,
    generatedAt: new Date().toISOString(),
    generatedBy: { tool: 'reviewkit', version: versionInfo.version },
    filters: { since: filter.since ?? null, pr: filter.pr ?? null, allRepos: filter.repo === undefined },
    repositories,
    runs,
    findingOutcomes,
    stageYield: stageYield(runs),
    ...(suggestions ? { nonFindingSuggestions: nonFindingSuggestions(db, filter, { headings: nonFindingHeadings }) } : {}),
    lite: liteStats(runs),
  }
}

let validate: ValidateFunction<StatsExport> | undefined

/** Where a document departs from spec/stats.schema.json; empty when it conforms. */
export function statsProblems(input: unknown): string[] {
  validate ??= new Ajv({ allErrors: true }).compile<StatsExport>(schema)
  return validate(input) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`)
}

// ---- CSV ----

type Cell = string | number | boolean | null | undefined

const TOKEN_COLUMNS = ['calls', 'input_tokens', 'cache_write_tokens', 'cache_read_tokens', 'output_tokens', 'total_tokens'] as const
const tokenCells = (usage: StageUsage | null): Cell[] => usage
  ? [usage.calls, usage.tokens.input, usage.tokens.cacheWrite, usage.tokens.cacheRead, usage.tokens.output, allTokens(usage.tokens)]
  : TOKEN_COLUMNS.map(() => null)

/** Column names per CSV kind. Stable: a new column is only ever appended, and a rename or removal bumps STATS_VERSION. */
export const CSV_COLUMNS = {
  runs: [
    'repository', 'run', 'pr', 'base', 'merge_base', 'head', 'level', 'mode', 'incremental', 'previous',
    'version', 'host', 'subagents', 'diff_bytes', 'budget_tokens', 'expected_paths', 'outside_paths',
    'started_at', 'finished_at', 'automated_ms', 'concurrent_ms', 'handoff_ms', 'before_finish_ms', 'finish_ms',
    'usage_collected_at', ...TOKEN_COLUMNS, 'usage_gaps',
    'findings', 'blocker', 'should_fix', 'test_improvement', 'follow_up',
    'new', 'still_there', 'resolved', 'filed', 'dismissed',
    'estimate_basis', 'estimated_input_tokens',
    'routing', 'automatic_level', 'lite_suggested', 'escalates', 'lite_misses', 'fast_approval', 'fast_approval_ready_misses',
    'setup_ms', 'script_ms',
  ],
  stages: [
    'repository', 'run', 'pr', 'level', 'incremental', 'stage', 'state', 'reason', 'model',
    'started_at', 'ended_at', 'elapsed_ms', ...TOKEN_COLUMNS, 'usage_models',
    'attempts', 'attempts_ms', 'script_ms',
  ],
  findings: [
    'repository', 'run', 'pr', 'head', 'level', 'incremental', 'finding_id', 'category', 'risk', 'rule',
    'path', 'start_line', 'end_line', 'quote', 'verification', 'models', 'status', 'decision', 'reason', 'stages',
    'dismissal_kind', 'track',
  ],
} as const
export type CsvKind = keyof typeof CSV_COLUMNS
export const CSV_KINDS = Object.keys(CSV_COLUMNS) as CsvKind[]

/**
 * One RFC 4180 cell. Null is an empty cell. Text that a spreadsheet would read
 * as a formula (=, +, -, @, tab or carriage return first) gets a leading `'`,
 * since quotes and reasons come from pull requests and reviewers.
 */
export function csvCell(value: Cell): string {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'string') return String(value)
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

const join = (values: string[]) => values.length ? values.join(';') : null

function runCells(run: StatsRun): Cell[] {
  const { settings, timing, findings, outcomes } = run
  return [
    run.repository, run.id, run.pr, run.base, run.mergeBase, run.head, run.level, run.mode, run.incremental, run.previous,
    run.version, settings?.host, settings?.subagents, settings?.diffBytes, settings?.budget?.tokens,
    run.scope ? run.scope.expectedPaths.length : null, run.scope ? run.scope.outsidePaths.length : null,
    run.startedAt, run.finishedAt, timing.automatedMs, timing.concurrentMs, timing.handoffMs, timing.beforeFinishMs, timing.finishMs,
    run.usage?.collectedAt, ...tokenCells(run.usage?.total ?? null), run.gaps.length ? run.gaps.join(' | ') : null,
    findings?.total, findings?.byCategory.Blocker, findings?.byCategory['Should fix'],
    findings?.byCategory['Test improvement'], findings?.byCategory['Follow-up'],
    outcomes?.new, outcomes?.stillThere, outcomes?.resolved, outcomes?.filed, outcomes?.dismissed,
    run.estimate?.basis, run.estimate?.inputTokens,
    run.routing?.source, run.routing?.automatic, levelTraits(run.level).recordsCoverage && run.routing ? run.liteSuggestion !== null : null,
    run.escalates?.run, run.escalates?.misses, run.fastApproval, run.escalates?.readyMisses,
    timing.setupMs, timing.scriptMs,
  ]
}

/** A run's usage per stage name, summed over hosts and models, with the models seen. */
function usageByStage(run: StatsRun): Map<string, StageUsage & { models: Set<string> }> {
  const out = new Map<string, StageUsage & { models: Set<string> }>()
  for (const row of run.usage?.rows ?? []) {
    const entry = out.get(row.stage) ?? { calls: 0, tokens: noTokens(), models: new Set<string>() }
    entry.calls += row.calls
    addTokens(entry.tokens, row.tokens)
    entry.models.add(`${row.agent}/${row.model}`)
    out.set(row.stage, entry)
  }
  return out
}

function stageCells(run: StatsRun): Cell[][] {
  const usage = usageByStage(run)
  const stage = (name: string, recorded?: StatsStage): Cell[] => {
    const used = usage.get(name)
    return [
      run.repository, run.id, run.pr, run.level, run.incremental, name, recorded?.state, recorded?.reason, recorded?.model,
      recorded?.startedAt, recorded?.endedAt, recorded?.elapsedMs, ...tokenCells(used ?? null), join(used ? [...used.models].sort() : []),
      recorded?.attempts, recorded?.attemptsMs, recorded?.scriptMs,
    ]
  }
  const known = new Set(run.stages.map(({ stage: name }) => name))
  // Usage outside the run's own stages: setup before the first marker, and calls with no stage.
  const extra = [...usage.keys()].filter((name) => !known.has(name))
  return [...run.stages.map((s) => stage(s.stage, s)), ...extra.map((name) => stage(name))]
}

const findingCells = (run: StatsRun): Cell[][] => (run.findings?.items ?? []).map((f) => [
  run.repository, run.id, run.pr, run.head, run.level, run.incremental, f.findingId, f.category, f.risk, f.rule,
  f.path, f.startLine, f.endLine, f.quote, f.verification, join(f.models), f.status, f.decision, f.reason, join(f.stages ?? []),
  f.dismissalKind, f.track,
])

/** One CSV table of the export: a header row, then a row per run, per run stage, or per finding. */
export function statsCsv(doc: StatsExport, kind: CsvKind): string {
  const rows: Cell[][] = kind === 'runs' ? doc.runs.map(runCells)
    : kind === 'stages' ? doc.runs.flatMap(stageCells)
    : doc.runs.flatMap(findingCells)
  return [CSV_COLUMNS[kind] as readonly string[], ...rows].map((row) => row.map(csvCell).join(',')).join('\n') + '\n'
}

// ---- summary ----

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2)
}

/** One stage's final state across finished reviews, as `status --verbose` and the TUI's Usage screen count it. */
export interface StageOutcome {
  stage: string
  /** Reviews where it ran: neither skipped nor still pending. A failed stage that was retried counts by its final state. */
  ran: number
  done: number
  /** Left failed. */
  failed: number
  /** Still pending in a finished review: never started. */
  pending: number
  /** Skipped, leaving out skips of a stage the level never has (as stage yield does). */
  skipped: number
  /** Each review that left it failed, with the reason recorded. */
  failures: { run: string; reason: string | null }[]
  /** Skips by kind (skip-reasons.ts), then by the reason recorded, most first. */
  skips: { kind: SkipKind; reason: string | null; runs: string[] }[]
}

/**
 * Each stage's final state over `runs`, in workflow order (runs.ts `STAGES`, the
 * order a run lists its stages in), then any stage this version doesn't know, by name.
 */
export function stageOutcomes(runs: StatsRun[]): StageOutcome[] {
  const stages = new Map<string, StageOutcome>()
  for (const run of runs) {
    for (const { stage, state, reason } of run.stages) {
      if (state === 'skipped' && !levelHasStage(run.level, stage)) continue
      const entry = stages.get(stage) ?? { stage, ran: 0, done: 0, failed: 0, pending: 0, skipped: 0, failures: [], skips: [] }
      stages.set(stage, entry)
      if (state === 'pending') entry.pending++
      else if (state === 'skipped') {
        entry.skipped++
        const kind = skipKind(reason)
        const skip = entry.skips.find((s) => s.kind === kind && s.reason === reason)
        if (skip) skip.runs.push(run.id)
        else entry.skips.push({ kind, reason, runs: [run.id] })
      } else {
        entry.ran++
        if (state === 'done') entry.done++
        if (state === 'failed') {
          entry.failed++
          entry.failures.push({ run: run.id, reason })
        }
      }
    }
  }
  const kindOrder = (kind: SkipKind) => SKIP_KINDS.indexOf(kind)
  const order = (stage: string) => { const at = (WORKFLOW as readonly string[]).indexOf(stage); return at < 0 ? WORKFLOW.length : at }
  return [...stages.values()].sort((a, b) => order(a.stage) - order(b.stage) || a.stage.localeCompare(b.stage)).map((entry) => ({
    ...entry,
    skips: entry.skips.sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind) || b.runs.length - a.runs.length || (a.reason ?? '').localeCompare(b.reason ?? '')),
  }))
}

export const tokens = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n)
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** The text `reviewkit status --verbose` prints: reviews by level and scope, median tokens, heaviest stages and models, stage failures, finding outcomes. */
export function statsSummary(doc: StatsExport): string[] {
  const where = !doc.filters.allRepos ? doc.repositories[0]
    : `${doc.repositories.length} ${doc.repositories.length === 1 ? 'repository' : 'repositories'}`
  const window = [doc.filters.pr !== null && `PR #${doc.filters.pr}`, doc.filters.since && `finished since ${doc.filters.since}`].filter(Boolean).join(', ')
  const lines = [`${plural(doc.runs.length, 'finished review')} in ${where}${window ? ` (${window})` : ''}.`]
  if (!doc.runs.length) return lines

  const levels = [...new Set(doc.runs.map(({ level }) => level))].sort()
  lines.push('', ['LEVEL', 'FULL', 'INCREMENTAL', 'WITH USAGE', 'MEDIAN TOKENS'].join('\t'))
  for (const level of levels) {
    const runs = doc.runs.filter((run) => run.level === level)
    const measured = runs.filter(({ usage }) => usage).map(({ usage }) => allTokens(usage!.total.tokens))
    const middle = median(measured)
    lines.push([level, runs.filter((r) => !r.incremental).length, runs.filter((r) => r.incremental).length,
      measured.length, middle === null ? 'unavailable' : tokens(middle)].join('\t'))
  }

  const stageTotals = new Map<string, number>()
  const modelTotals = new Map<string, number>()
  for (const run of doc.runs) {
    for (const row of run.usage?.rows ?? []) {
      const used = allTokens(row.tokens)
      stageTotals.set(row.stage, (stageTotals.get(row.stage) ?? 0) + used)
      const model = `${row.agent}/${row.model}`
      modelTotals.set(model, (modelTotals.get(model) ?? 0) + used)
    }
  }
  const top = (totals: Map<string, number>) =>
    [...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 5).map(([name, n]) => `${name} ${tokens(n)}`).join(', ')
  const withUsage = doc.runs.filter(({ usage }) => usage).length
  lines.push('')
  if (withUsage) {
    lines.push(`Most tokens, over ${plural(withUsage, 'review')} with recorded usage:`, `  stages: ${top(stageTotals)}`, `  models: ${top(modelTotals)}`)
  } else lines.push('No usage recorded. reviewkit status <run> --verbose --record saves it while host logs are available.')

  const failed = stageOutcomes(doc.runs).filter(({ failed: n }) => n)
  lines.push(failed.length
    ? `Stages left failed: ${failed.map(({ stage, ran: n, failed: f }) => `${stage} ${f} of ${n} (${Math.round(100 * f / n)}%)`).join(', ')}`
    : 'Stages left failed: none. A failed stage that was retried is not counted.')

  const { runs: tracked, byRule, byModel } = doc.findingOutcomes
  lines.push('', `Finding outcomes from ${plural(tracked.tracked, 'run')} with statuses` +
    (tracked.untracked ? ` and ${plural(tracked.untracked, 'older run')} without (counted as unknown)` : '') +
    '. Counts per PR finding, not a quality score.')
  if (!byRule.length) lines.push('No findings recorded.')
  else {
    const columns = ['findings', 'filed', 'dismissed', 'resolved', 'unknown'] as const
    type Row = Record<(typeof columns)[number], number> & { dismissedByKind: Record<ReadDismissalKind, number> }
    // Dismissals by kind follow the existing columns; "untyped" is a dismissal recorded before kinds.
    const kinds = [['contradicted', 'CONTRADICTED'], ['decided', 'DECIDED'], ['not-worth-it', 'NOT WORTH IT'], ['unknown', 'UNTYPED']] as const
    const table = (title: string, rows: { name: string; counts: Row }[]) => [
      [title, ...columns.map((c) => c.toUpperCase()), ...kinds.map(([, label]) => label)].join('\t'),
      ...rows.map(({ name, counts }) => [name, ...columns.map((c) => counts[c]), ...kinds.map(([kind]) => counts.dismissedByKind[kind])].join('\t')),
    ]
    lines.push('', ...table('RULE', byRule.map(({ rule, ...counts }) => ({ name: rule, counts }))))
    lines.push('', ...table('MODEL', byModel.map(({ model, ...counts }) => ({ name: model, counts }))))
    lines.push('', 'CONTRADICTED, DECIDED and NOT WORTH IT split DISMISSED by kind; UNTYPED counts dismissals recorded before kinds.')
  }
  const suggestions = doc.nonFindingSuggestions ?? []
  if (suggestions.length) {
    lines.push('', `Suggested non-findings: the same point dismissed as contradicted or decided on two or more PRs. If one holds, add it to ${ORG_NON_FINDINGS_PATH}.`)
    for (const { repository, entry } of suggestions) lines.push('', ...(doc.filters.allRepos ? [`In ${repository}:`, ''] : []), entry)
  }

  const lite = doc.lite
  if (lite && lite.runs.recorded) {
    const share = (counts: LiteStats['routed']) => LEVELS.map((level) =>
      `${level} ${counts[level]}${counts.total ? ` (${Math.round(100 * counts[level] / counts.total)}%)` : ''}`).join(', ')
    const { liteRuns, escalations: up } = lite
    lines.push('', `Routing, over ${plural(lite.runs.recorded, 'review')} that recorded it` +
      (lite.runs.unrecorded ? ` (left out: ${lite.runs.unrecorded} older)` : '') + ':',
    `  routed: ${lite.routed.total ? share(lite.routed) : 'none'}`,
    `  overridden: ${lite.overridden.total ? share(lite.overridden) : 'none'}`,
    `Lite reviews: ${liteRuns.total}, ${liteRuns.suggested} suggesting a deeper level. Followed by a full, deeper review: ${up.total}` +
      (up.total ? ` (${up.suggested} suggested by Lite, ${up.sameHead} on the same head)` : '') + '.')
    if (up.total) {
      lines.push(`  Their findings on lines Lite covered: ${CATEGORIES.map((c) => `${c} ${up.onCovered[c]}`).join(', ')}. Lite misses (Blocker or Should fix): ${up.misses}.`)
    }
  }

  const fastApproval = lite?.fastApproval
  if (fastApproval) {
    const { ready, closerLook, readyEscalations, readyMisses } = fastApproval
    lines.push(`Fast approval: ${ready} ready, ${closerLook} closer look. Lite misses after a ready verdict: ${readyMisses} across ${plural(readyEscalations, 'deeper review')}.`)
  }

  const stageYield = doc.stageYield
  if (stageYield) {
    const { measured, noUsage, noStatuses } = stageYield.runs
    const left = [noUsage && `${noUsage} without usage`, noStatuses && `${noStatuses} without statuses`].filter(Boolean)
    lines.push('', `Accepted findings per 1k input tokens, over ${plural(measured, 'run')} with usage and statuses` +
      (left.length ? ` (left out: ${left.join(', ')})` : '') + '. Accepted is filed or resolved, and not dismissed.')
    const per1k = (r: number | null) => r === null ? 'n/a' : r.toFixed(3)
    const minutes = (ms: number | null) => ms === null ? 'n/a' : `${Math.round(ms / 60_000)}m`
    const skips = (skipped: Partial<Record<string, number>>) => Object.entries(skipped).map(([kind, n]) => `${kind} ${n}`).join(', ') || '-'
    for (const { level, total, stages } of stageYield.levels) {
      lines.push('', ['LEVEL ' + level, 'INPUT', 'FINDINGS', 'UNIQUE', 'BLOCKER', 'ACCEPTED', 'UNIQUE ACC', 'DISMISSED', 'OPEN', 'PER 1K', 'TIME', 'SKIPPED'].join('\t'))
      for (const row of [...stages, { stage: 'all stages', ...total }]) {
        lines.push([row.stage, row.inputTokens === null ? 'n/a' : tokens(row.inputTokens), row.findings, row.uniqueFindings ?? 'n/a', row.blockers ?? 'n/a', row.accepted,
          row.uniqueAccepted ?? 'n/a', row.dismissed, row.open, per1k(row.acceptedPer1kInputTokens), minutes(row.elapsedMs ?? null), skips(row.skipped ?? {})].join('\t'))
      }
      for (const { stage, outputs } of stages) {
        if (!outputs) continue
        // A count some runs didn't record says how many it covers.
        const over = (field: keyof NonNullable<typeof outputs.known>) => outputs.known?.[field] === undefined ? '' : ` in ${plural(outputs.known[field]!, 'run')}`
        const known = (n: number | undefined, words: string) => n === undefined ? [] : [`${n} ${words}`]
        const parts = [
          ...known(outputs.casesPlanned, `cases planned${over('casesPlanned')}${outputs.highRiskCases === undefined ? '' : ` (H: ${outputs.highRiskCases}${over('highRiskCases')})`}`),
          ...(outputs.casesMapped === undefined ? [] : [`${outputs.casesMapped} of ${outputs.casesAssessed} cases mapped to a test${over('casesMapped')}`]),
          ...known(outputs.untestedHighRisk, `untested high-risk${over('untestedHighRisk')}`),
          ...(outputs.revertTests ? [`revert check tests${over('revertTests')}: ${Object.entries(outputs.revertTests).map(([verdict, n]) => `${verdict} ${n}`).join(', ')}`] : []),
        ]
        if (parts.length) lines.push(`${stage} produced, over ${plural(outputs.runs, 'run')}: ${parts.join('; ')}`)
      }
    }
  }
  return lines
}
