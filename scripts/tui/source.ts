/**
 * Where the report browser gets its data and makes its changes: the state
 * database, through the same functions the CLI commands use. Reading is what
 * `status` and `finding status` read; filing and dismissing is
 * `finding file|dismiss` (decideFindings). Never report.md.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { reviewProblems } from '../review/check-review'
import { decideFindings } from '../review/findings'
import { runStatus } from '../review/lifecycle'
import { repoRoot } from '../review/run-context'
import { parseRunId } from '../review/runs'
import { finishedRuns, getRun, openRepoDb, reviewRecordOf, type Db, type Run } from '../review/state'
import { isTargetKey } from '../review/target'
import { isTestingRun } from '../review/testing'
import { safeText, sanitize, type Mark, type Review } from './model'

/** One finished review, as the run picker lists it (the rows of `reviewkit status`). */
export interface RunSummary {
  id: string
  /** "PR #7", or the target key for a target other than a PR. */
  subject: string
  pr: number
  target: string
  level: string
  qa: boolean
  finishedAt: string | null
  findings: number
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
  open(id: string): OpenedRun
  /** Record a decision as `finding file|dismiss` does; returns the lines that command prints. Throws when refused. */
  decide(id: string, findingIds: string[], decision: Decision, reason?: string, kind?: string): Promise<string[]>
  close(): void
}

function summaryOf(run: Run & { findingCount?: number }): RunSummary {
  return {
    id: run.id, pr: run.pr, target: run.target, subject: run.pr > 0 ? `PR #${run.pr}` : run.target, level: run.level,
    qa: isTestingRun(run), finishedAt: run.finishedAt, findings: run.findingCount ?? 0,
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

export function openSource(root = repoRoot()): ReviewSource {
  const { db, repo } = openRepoDb(root)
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
    close: () => db.close(),
  }
}

/**
 * The run `reviewkit ui [<run|pr|target>]` opens: that run, the newest
 * finished run of that PR or target, or with nothing given the newest
 * finished review in the repository. Undefined when there is none.
 */
export function initialRun(recent: RunSummary[], arg?: string): string | undefined {
  if (arg === undefined) return recent[0]?.id
  if (parseRunId(arg)) return arg
  if (/^[1-9]\d*$/.test(arg)) {
    const found = recent.find((run) => run.pr === Number(arg))
    if (!found) throw new Error(`reviewkit ui: PR #${arg} has no finished review here; \`reviewkit status ${arg}\` lists its runs`)
    return found.id
  }
  if (isTargetKey(arg)) {
    const found = recent.find((run) => run.target === arg)
    if (!found) throw new Error(`reviewkit ui: ${arg} has no finished review here; \`reviewkit status ${arg}\` lists its runs`)
    return found.id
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
    open: (id) => clean(() => source.open(id)),
    decide: (id, findingIds, decision, reason, kind) => source.decide(id, findingIds, decision, reason, kind).then(
      (lines) => sanitize(lines),
      (error: unknown) => { throw new Error(safeText(error instanceof Error ? error.message : String(error))) },
    ),
    close: () => source.close(),
  }
}
