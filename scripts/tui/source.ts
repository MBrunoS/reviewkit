/**
 * Where the report browser gets its data and makes its changes: the state
 * database, through the same functions the CLI commands use. Reading is what
 * `status` and `finding status` read; filing and dismissing is
 * `finding file|dismiss` (decideFindings). Never report.md.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assess, budgetRowOf, tokensOf } from '../review/budget'
import { reviewProblems } from '../review/check-review'
import { decideFindings } from '../review/findings'
import { runStatus } from '../review/lifecycle'
import { repoOverview, type RepoOverview } from '../review/overview'
import { profileOf, type RunProfile } from '../review/profiles'
import { liveJob, revertOff } from '../review/revert-job'
import { repoRoot } from '../review/run-context'
import { nextStages, parseRunId, PREREQUISITES, type RunState, type Stage } from '../review/runs'
import { DEFAULT_SETTINGS, loadSettings } from '../review/settings'
import { activeRuns, finishedRuns, getRun, leaseExpired, openRepoDb, reviewRecordOf, runDetails, stagesOf, type Db, type Run } from '../review/state'
import { isTargetKey } from '../review/target'
import { inputOf, type UsageSummary } from '../review/usage'
import { safeText, sanitize, type Mark, type Review } from './model'
import { runGroup } from './process-group'
import type { RevertProgress, RunProgress, StageProgress, StageUsage, Usage } from './progress'

/** One run, as the run picker lists it: a finished review (the rows of `reviewkit status`), or one still going. */
export interface RunSummary {
  id: string
  /** `finished`, or for a run still going `active`, `preparing`, or `interrupted` once a headless lease ran out. */
  state: RunState
  /** "PR #7", or the target key for a target other than a PR. */
  subject: string
  pr: number
  target: string
  level: string
  /** What the run's profile shows after the level (`QA`), if anything. */
  label?: string
  /** Whether the run records code findings, so its findings count means something. */
  codeFindings: boolean
  createdAt: string
  finishedAt: string | null
  findings: number
  /** The commit reviewed, as `status` lists it. */
  head: string
}

export interface OpenedRun {
  run: RunSummary
  /** Absent when the run kept only its Markdown report (it predates review.json). */
  review?: Review
  marks: Map<string, Mark>
}

export type Decision = 'file' | 'dismiss'

export interface ReviewSource {
  /** The checkout that `path:line` locations resolve in. */
  root: string
  recent(): RunSummary[]
  /** The runs still going, newest first. */
  active(): RunSummary[]
  open(id: string): OpenedRun
  /**
   * Where a run is: its stages, budget and revert check, read from the
   * database and its workspace. Cheap enough to poll. `measured` is the
   * latest `measure` (null when it found nothing; undefined before the first),
   * which the budget is checked against.
   */
  progress(id: string, measured?: number | null): RunProgress
  /**
   * The input tokens the run used, from the host logs as `status <run> --verbose --json`
   * reports them. Reading the logs is slow and memory-hungry, so it runs in a
   * child process and resolves later; `signal` stops it.
   */
  measure(id: string, signal?: AbortSignal): Promise<Usage>
  /** Record a decision as `finding file|dismiss` does; returns the lines that command prints. Throws when refused. */
  decide(id: string, findingIds: string[], decision: Decision, reason?: string, kind?: string): Promise<string[]>
  /**
   * This repository's tokens, run outcomes and finding fates over all its
   * reviews (overview.ts), for the Usage screen. Absent where the source has
   * none (a fixture): the screen then says it can't be read.
   */
  overview?(): RepoOverview
  close(): void
}

/** What a run's profile says a run list shows: its label, and whether it has code findings to count. */
function labelOf(run: Run): Pick<RunSummary, 'label' | 'codeFindings'> {
  const { label, codeFindings } = profileOf(run)
  return { ...(label ? { label } : {}), codeFindings }
}

function summaryOf(run: Run & { findingCount?: number }): RunSummary {
  return {
    id: run.id, head: run.head, state: run.state === 'active' && leaseExpired(run) ? 'interrupted' : run.state, pr: run.pr, target: run.target,
    subject: run.pr > 0 ? `PR #${run.pr}` : run.target, level: run.level,
    ...labelOf(run), createdAt: run.createdAt, finishedAt: run.finishedAt, findings: run.findingCount ?? 0,
  }
}

/** What the run's profile says about a stage, so the screen doesn't decide from the purpose or level itself. */
function profileNote(profile: RunProfile, stage: Stage): string | undefined {
  if (profile.singlePass === stage) return 'the whole review, in one pass'
  if (profile.executeOnDemand && stage === 'execute') return 'only for an untested high-risk case'
  return undefined
}

/** The revert check: off and why, running, its saved result, or not started yet. Reads the workspace; never throws. */
function revertOf(run: Run, stages: { stage: Stage; state: string }[], settingOn: boolean): RevertProgress {
  const off = revertOff(run, settingOn)
  if (off) return { state: 'off', text: off }
  const ws = join(run.root, run.workspace)
  try {
    if (liveJob(ws)) return { state: 'running', text: "the PR's tests, with its source reverted" }
    const file = join(ws, 'revert-check.json')
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { applicable?: boolean; reason?: string; summary?: Record<string, number> }
      if (saved.applicable === false) return { state: 'done', text: `not applicable: ${saved.reason ?? 'no reason given'}` }
      const counts = Object.entries(saved.summary ?? {}).filter(([, n]) => typeof n === 'number' && n > 0).map(([verdict, n]) => `${n} ${verdict}`)
      return { state: 'done', text: counts.length ? counts.join(' · ') : 'no changed test case ran' }
    }
  } catch {
    // A result being written, or a workspace already trimmed: say nothing more than the stages do.
  }
  if (run.state !== 'active' && run.state !== 'preparing') return { state: 'not run', text: 'no result in the workspace' }
  const audit = stages.find((s) => s.stage === 'audit')?.state
  if (audit === 'pending' || audit === 'failed') return { state: 'waiting', text: 'starts before the audit' }
  return { state: 'not run', text: audit === 'skipped' ? 'no audit in this run' : `the audit is ${audit ?? 'absent'}` }
}

/** The settings' revert check switch, for runs started before it was pinned in their config. */
function revertSetting(): boolean {
  try {
    return loadSettings().stages.revertCheck
  } catch {
    return DEFAULT_SETTINGS.stages.revertCheck
  }
}

/** A run's progress, read from the database: what `status <run>` shows, `assess` for the budget (never `checkpoint`, which writes), and the revert check. */
export function progressOf(db: Db, run: Run, measured: number | null | undefined, settingOn: boolean): RunProgress {
  const stages = stagesOf(db, run.key)
  const details = runDetails(db, run, stages)
  const next = nextStages(details.state, stages)
  const going = details.state === 'active' || details.state === 'preparing'
  const satisfied = (stage: Stage) => ['done', 'skipped'].includes(stages.find((s) => s.stage === stage)?.state ?? (stage === 'second-explain' || stage === 'lenses' ? 'skipped' : 'pending'))
  const profile = profileOf(run)
  const views: StageProgress[] = stages.map((row) => ({
    stage: row.stage, state: row.state,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.inlineReason ? { inlineReason: row.inlineReason } : {}),
    waitingOn: row.state === 'pending' && going ? PREREQUISITES[row.stage].filter((s) => !satisfied(s)) : [],
    ready: (row.state === 'pending' || row.state === 'failed') && next.ready.includes(row.stage),
    ...(profileNote(profile, row.stage) ? { note: profileNote(profile, row.stage) } : {}),
  }))
  const row = budgetRowOf(db, run.key)
  const tokens = tokensOf(db, run)
  // checkpoint()'s rule: while the run is active with a budget, only a fresh measurement can spend it;
  // otherwise the recorded count stands. A recorded count is never shown as measured.
  const fresh = measured ?? null
  const used = tokens !== null && run.state === 'active' ? fresh : fresh ?? row?.used ?? null
  const { status } = assess({
    tokens, used, decision: row?.decision ?? null, mode: run.mode,
    policy: run.config?.budget?.headless ?? 'skip-optional', stages,
  })
  return {
    run: summaryOf(run),
    state: details.state, mode: run.mode,
    ...(details.activity ? { activity: details.activity as RunProgress['activity'] } : {}),
    ...(details.waitingFor ? { waitingFor: details.waitingFor } : {}),
    ...(details.disposition ? { disposition: details.disposition } : {}),
    ...(details.dispositionDetail ? { dispositionDetail: details.dispositionDetail } : {}),
    ...(details.dispositionAt ? { dispositionAt: details.dispositionAt } : {}),
    createdAt: run.createdAt, finishedAt: run.finishedAt,
    stages: views,
    budget: {
      tokens: status.tokens, used: status.used, measured: fresh !== null, recorded: row?.used ?? null, state: status.state, decision: status.decision,
      checkpoint: status.decisionRequired, optionalPending: status.optionalPending,
    },
    revert: revertOf(run, stages, settingOn),
  }
}

/** The structured review a finished run keeps: the database's copy, which survives cleanup, else the workspace's review.json once it passes the review schema. */
export function reviewOfRun(db: Db, run: Run): Review | undefined {
  const stored = reviewRecordOf(db, run.key)?.review
  if (stored?.findings) return stored
  const file = join(run.root, run.workspace, 'review.json')
  if (!existsSync(file)) return undefined
  // The workspace copy is a file anyone can edit: check it as `check review` does before drawing it.
  let review: unknown
  try {
    review = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new Error(`reviewkit ui: run ${run.id}'s review.json isn't JSON (${(error as Error).message}); \`reviewkit report ${run.id} --show\` prints its report`)
  }
  const problems = reviewProblems(review)
  if (problems.length) throw new Error(`reviewkit ui: run ${run.id}'s review.json isn't a valid review: ${problems[0]}`)
  return review as Review
}

/** The CLI bundle: beside this file in dist/, or the clone's dist/reviewkit.mjs when run from scripts/tui (tests). */
export function cliBundle(from = dirname(fileURLToPath(import.meta.url))): string {
  const file = [join(from, 'reviewkit.mjs'), join(from, '..', '..', 'dist', 'reviewkit.mjs')].find((path) => existsSync(path))
  if (!file) throw new Error('reviewkit ui: dist/reviewkit.mjs not found, so tokens can\'t be measured')
  return file
}

/** How long one token measurement may take before it is stopped. */
export const MEASURE_TIMEOUT_MS = 5 * 60_000

/**
 * `reviewkit status <run> --verbose --json` in a child process: the usage code
 * `status --verbose` runs (usage.ts, read-only without --record), with the
 * log reading's time and memory kept off the TUI's process, so keys stay
 * responsive. The child leads its own process group (process-group.ts): an
 * abort (leaving run progress), the timeout or the TUI's exit stops the git
 * or gh it waits on too.
 */
export function measureInChild(root: string, id: string, active: boolean, signal?: AbortSignal, { bundle = cliBundle(), timeoutMs = MEASURE_TIMEOUT_MS }: { bundle?: string; timeoutMs?: number } = {}): Promise<Usage> {
  return runGroup(process.execPath, ['--disable-warning=ExperimentalWarning', bundle, 'status', id, '--verbose', '--json'],
    { cwd: root, signal, timeoutMs }).then(({ code, stdout, stderr, error, stopped }) => {
    if (stopped) throw new Error(`tokens not measured: reviewkit status ${stopped}`)
    // It exits 1 when nothing could be attributed, and still prints the collection's gaps.
    let out: Partial<UsageSummary> & { collection?: { gaps?: string[]; fromRecord?: boolean } }
    try {
      out = JSON.parse(stdout)
    } catch {
      const said = stderr.split('\n').find((line) => line.trim())?.trim()
      const why = error?.message.split('\n')[0] ?? `reviewkit status exited with ${code ?? 'a signal'} and printed no JSON${said ? `: ${said}` : ''}`
      throw new Error(`tokens not measured: ${why}`)
    }
    const gaps = out.collection?.gaps ?? []
    // status prefers a saved record when the live logs are missing or smaller; checkpoint() reads the live logs
    // only, so for a run still going a saved record is no measurement.
    if (active && out.collection?.fromRecord) return { used: null, gaps: ['Only a saved usage record was found; the live host logs are missing or incomplete.', ...gaps] }
    // Each stage's input tokens, its calls and the models that made them, added up over agents, models and roles.
    const stages: Record<string, StageUsage> = {}
    for (const row of out.rows ?? []) {
      const entry = stages[row.stage] ??= { tokens: 0, calls: 0, models: [] }
      entry.tokens += inputOf(row.tokens)
      entry.calls += row.calls
      if (row.model && !entry.models.includes(row.model)) entry.models.push(row.model)
    }
    return { used: out.total ? inputOf(out.total.tokens) : null, gaps, stages }
  })
}

export function openSource(root = repoRoot()): ReviewSource {
  const { db, repo } = openRepoDb(root)
  const settingOn = revertSetting()
  const known = (id: string): Run => {
    const run = getRun(db, repo, id)
    if (!run) throw new Error(`reviewkit ui: no run ${id} in this repository; \`reviewkit status\` lists the finished reviews`)
    return run
  }
  const finished = (id: string): Run => {
    const run = getRun(db, repo, id)
    if (!run) throw new Error(`reviewkit ui: no run ${id} in this repository; \`reviewkit status\` lists the finished reviews`)
    if (run.state !== 'finished') {
      throw new Error(`reviewkit ui: run ${id} is ${run.state}; the report browser opens finished reviews (\`reviewkit status ${id}\` shows where it is)`)
    }
    return run
  }
  return {
    root,
    recent: () => finishedRuns(db, repo).map(summaryOf),
    active: () => activeRuns(db, repo).map(summaryOf),
    progress: (id, used) => progressOf(db, known(id), used, settingOn),
    measure: async (id, signal) => {
      const run = known(id)
      return measureInChild(root, id, run.state === 'active', signal)
    },
    open(id) {
      const run = finished(id)
      const review = reviewOfRun(db, run)
      const marks = new Map<string, Mark>()
      for (const f of runStatus(db, run).findings) {
        if (f.decision === 'filed' || f.decision === 'dismissed') marks.set(f.findingId, { decision: f.decision, ...(f.dismissalKind ? { kind: f.dismissalKind } : {}), ...(f.reason ? { reason: f.reason } : {}) })
      }
      return { run: summaryOf(run), review, marks }
    },
    async decide(id, findingIds, decision, reason, kind) {
      const { recorded, suggestions } = await decideFindings(db, { run: finished(id), repo, root }, findingIds, decision, reason, kind)
      return [recorded, ...(suggestions.length ? ['Dismissed on two or more PRs now: `reviewkit status --verbose` shows the suggested non-findings entry'] : [])]
    },
    overview: () => repoOverview(db, repo),
    close: () => db.close(),
  }
}

/**
 * The run `reviewkit ui [<run|pr|target>]` opens: that run; for a PR or
 * target its newest run, finished or still going (the newest by sequence,
 * so a stale active run doesn't hide a newer review); with nothing given the
 * newest finished review in the repository. Undefined when there is none.
 */
export function initialRun(recent: RunSummary[], arg?: string, active: RunSummary[] = []): string | undefined {
  if (arg === undefined) return recent[0]?.id
  if (parseRunId(arg)) return arg
  const newest = (keep: (run: RunSummary) => boolean) => [...active, ...recent].filter(keep)
    .sort((a, b) => (parseRunId(b.id)?.seq ?? 0) - (parseRunId(a.id)?.seq ?? 0))[0]?.id
  if (/^[1-9]\d*$/.test(arg)) {
    const found = newest((run) => run.pr === Number(arg))
    if (!found) throw new Error(`reviewkit ui: PR #${arg} has no review here; \`reviewkit status ${arg}\` lists its runs`)
    return found
  }
  if (isTargetKey(arg)) {
    const found = newest((run) => run.target === arg)
    if (!found) throw new Error(`reviewkit ui: ${arg} has no review here; \`reviewkit status ${arg}\` lists its runs`)
    return found
  }
  throw new Error(`reviewkit ui: not a run, PR or target: ${arg}. usage: reviewkit ui [<run|pr>]`)
}

/**
 * `source` with everything it returns, and every error it throws, passed
 * through sanitize: the one place review text, run data, paths and messages
 * enter the screen (#124). The App wraps whatever source it is given.
 */
export function safeSource(source: ReviewSource): ReviewSource {
  const clean = <T>(read: () => T): T => {
    try {
      return sanitize(read())
    } catch (error) {
      throw new Error(safeText(error instanceof Error ? error.message : String(error)))
    }
  }
  return {
    root: safeText(source.root),
    recent: () => clean(() => source.recent()),
    active: () => clean(() => source.active()),
    open: (id) => clean(() => source.open(id)),
    progress: (id, used) => clean(() => source.progress(id, used)),
    measure: (id, signal) => {
      let measuring: Promise<Usage>
      try {
        measuring = source.measure(id, signal)
      } catch (error) {
        return Promise.reject(new Error(safeText(error instanceof Error ? error.message : String(error))))
      }
      return measuring.then(
        (usage) => sanitize(usage),
        (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
      )
    },
    decide: (id, findingIds, decision, reason, kind) => source.decide(id, findingIds, decision, reason, kind).then(
      (lines) => sanitize(lines),
      (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
    ),
    ...(source.overview ? { overview: () => clean(() => source.overview!()) } : {}),
    close: () => source.close(),
  }
}
