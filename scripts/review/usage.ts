#!/usr/bin/env tsx
/**
 * What a review cost, in tokens, read from the agent's own session logs.
 *
 *   reviewkit status 3355-2 --verbose         # the run's stages, then a table: tokens per stage and model
 *   reviewkit status 3355-2 --verbose --line  # one line, for the report's footer
 *   reviewkit status 3355-2 --verbose --json
 *   reviewkit status 3355 --verbose           # the PR's newest run
 *   add --record to save the breakdown and known gaps
 *
 * Collection reads host logs and saves aggregate counts without retaining
 * transcripts in the database (the log cache, log-cache.ts, keeps the parsed
 * prompts, calls and counts per log, so the next read parses only what was
 * appended): logs.ts finds and parses them, attribution.ts decides which
 * calls belong to the review and to which stage, and usage-format.ts writes
 * the result.
 */
import { describeTarget, isTargetKey, prKey, prOf } from './target'
import { join } from 'node:path'

import { readJson } from './json'
import { usageError, type Args } from './args'
import { repoRoot } from './run-context'
import { parseRunId } from './runs'
import { openRepoDb, targetNumber, transaction, type Db } from './db'
import { getRun, runsOf, stagesOf, type Run } from './run-records'
import { recordUsage, runEstimateOf, saveUsageCollection, usageCollectionOf, usageHistory, usageOf } from './history'
import { isStoredLevel, type InputEstimate, type StoredLevel } from './depth'
import { knownModel } from './verification'
import { addTokens, inputOf, noTokens, readLogs, type Tokens } from './logs'
import { attribute, stemOf, type Stem, type UsageRow, type UsageSummary } from './attribution'
import { formatLine, formatTable } from './usage-format'

export interface UsageCollection {
  schema: 1
  collectedAt: string
  /** Optional for records written before the collection phase was captured. */
  phase?: 'draft' | 'closeout'
  summary: UsageSummary | null
  gaps: string[]
  /**
   * Lines of host logs no accessor recognised (logs.ts): in the review's own
   * logs (with any of its conversations' logs that gave nothing), plus those in
   * logs that gave nothing and can't be tied to any conversation; or, when no
   * review was found, in every log read.
   */
  unrecognisedLines?: number
}

export const UNRECOGNISED_IN_REVIEW = "Some lines of this review's host logs are in a shape ReviewKit doesn't recognise, so some usage may be missing."
export const UNRECOGNISED_IN_LOGS = "Some of this repository's recent host logs are in a shape ReviewKit doesn't recognise; if they hold this review, its usage is missing."


export function collectUsage(db: Db, run: Run, stages = stagesOf(db, run.key)): UsageCollection {
  let summary: UsageSummary | null
  let unrecognised: { review: number; unlinked: number; all: number }
  const collectedAt = new Date().toISOString()
  const finish = stages.find(({ stage }) => stage === 'finish')
  const phase = run.state === 'finished' || finish?.startedAt ? 'closeout' : 'draft'
  try {
    ({ summary, unrecognised } = readUsage(run.root, stemOf(run), run))
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error
    return { schema: 1, collectedAt, phase, summary: null, gaps: ['Host logs could not be read.'] }
  }
  const gaps: string[] = []
  if (!summary?.rows.length) gaps.push('No attributable host token records were found.')
  else {
    const missing = stages.filter(({ stage, state }) =>
      (state === 'done' || state === 'running') && !summary.rows.some((row) => row.stage === stage))
    if (missing.length) gaps.push(`No usage attributed to ${missing.map(({ stage }) => stage).join(', ')}.`)
    if (summary.rows.some(({ model }) => !knownModel(model))) gaps.push('Some calls have unknown models.')
    if (summary.rows.some(({ stage }) => stage === 'other')) gaps.push('Some calls have no stage attribution.')
    if (summary.sessions.codex && !summary.sessions.guardian) {
      gaps.push('No Codex guardian auto-review log was matched; if commands were approved through it, that usage is absent.')
    }
    if (run.mode === 'interactive' || finish?.startedAt) {
      gaps.push('Collection may omit calls after the closeout snapshot.')
    }
  }
  // A host that changed its log format shows here, not as silent zeros (logs.ts):
  // counted in the review's own logs, or in all of them when none held it.
  const found = !!summary?.rows.length
  // A log that gave nothing and can't be tied to the review may be the review's
  // in a format we don't read: better a gap too many than a silent zero.
  if (found && unrecognised.review) gaps.push(UNRECOGNISED_IN_REVIEW)
  if (found ? unrecognised.unlinked : unrecognised.all) gaps.push(UNRECOGNISED_IN_LOGS)
  const lines = found ? unrecognised.review + unrecognised.unlinked : unrecognised.all
  return { schema: 1, collectedAt, phase, summary: found ? summary : null, gaps, ...(lines ? { unrecognisedLines: lines } : {}) }
}

export function recordCollection(
  db: Db, run: Run, candidate: UsageCollection,
  { diffBytes, trainEstimate = true }: { diffBytes?: number; trainEstimate?: boolean } = {},
): UsageCollection {
  return transaction(db, () => {
    const stored = usageCollectionOf(db, run.key)
    if (preferStored(stored, candidate)) return stored
    saveUsageCollection(db, run.key, candidate)
    const next = candidate.summary
    const bytes = run.config?.diffBytes ?? diffBytes
    if (trainEstimate && next && !run.incremental && bytes !== undefined && isStoredLevel(run.level)) {
      recordUsage(db, run.key, { level: run.level, diffBytes: bytes, inputTokens: inputOf(next.total.tokens) })
    }
    return candidate
  })
}

/**
 * A later collection with pruned logs must not replace measured data. It is
 * compared by agent, role and model, whatever the stage: a fixed parser may
 * move tokens between stages (as reading claims past the start of Codex's
 * output did), and that correction should be recorded. Pruned logs lower a
 * total instead.
 */
export function preferStored(stored: UsageCollection | undefined, live: UsageCollection): stored is UsageCollection {
  const old = stored?.summary
  const next = live.summary
  if (!old) return false
  if (!next || next.start !== old.start || next.sessions.claude < old.sessions.claude || next.sessions.codex < old.sessions.codex) return true
  const totals = (rows: UsageRow[]) => {
    const out = new Map<string, { calls: number; tokens: Tokens }>()
    for (const row of rows) {
      const key = [row.agent, row.role ?? '', row.model].join('\u0000')
      const total = out.get(key) ?? { calls: 0, tokens: noTokens() }
      total.calls += row.calls
      addTokens(total.tokens, row.tokens)
      out.set(key, total)
    }
    return out
  }
  const now = totals(next.rows)
  return [...totals(old.rows)].some(([key, was]) => {
    const current = now.get(key)
    return !current || current.calls < was.calls ||
      Object.entries(was.tokens).some(([name, count]) => current.tokens[name as keyof Tokens] < count)
  })
}

function readUsage(root: string, pr: Stem, run?: Run): { summary: UsageSummary | null; unrecognised: { review: number; unlinked: number; all: number } } {
  const logs = readLogs(root, run)
  const found = attribute(logs.streams, pr, run?.createdAt, run)
  const { linked, unlinked } = found ? logs.unrecognisedFor(found.streams) : { linked: 0, unlinked: 0 }
  return { summary: found?.summary ?? null, unrecognised: { review: linked, unlinked, all: logs.unrecognised } }
}

/** The command, run by cli.ts with its arguments already parsed. */
export function main({ positionals, values }: Args): void {
  const target = positionals[0]
  if (positionals.length !== 1 || !(/^[1-9]\d*$/.test(target) || isTargetKey(target) || parseRunId(target))) {
    usageError('usage: reviewkit status <run|pr|target> --verbose [--line | --json] [--record]')
  }
  const root = repoRoot()
  const { db, repo } = openRepoDb(root)
  const key = parseRunId(target)?.target ?? (isTargetKey(target) ? target : prKey(Number(target)))
  const number = targetNumber(db, repo, key)
  const pr: Stem = prOf(key) ?? key
  // A PR number or target key means its newest run. Without a recorded run, the logs alone still answer.
  const run: Run | undefined = parseRunId(target) ? getRun(db, repo, target) : number === undefined ? undefined : runsOf(db, repo, number)[0]
  if (parseRunId(target) && !run) {
    console.error(`reviewkit status: no run ${target} in this repository`)
    process.exit(1)
  }
  // meta.json is gone after the trim; the recorded sample still has the run's level and size.
  const workspace = run
    ? readJson<{ depth?: { level: StoredLevel }; diffBytes?: number; incremental?: boolean; estimate?: InputEstimate }>(join(run.root, run.workspace, 'meta.json'))
    : undefined
  const live = run ? collectUsage(db, run) : undefined
  const stored = run ? usageCollectionOf(db, run.key) : undefined
  const collection = run && live && values.record ? recordCollection(db, run, live, { diffBytes: workspace?.diffBytes })
    : live && preferStored(stored, live) ? stored : live
  const summary = run ? collection?.summary : readUsage(root, pr).summary
  const fromRecord = collection !== undefined && collection !== live
  const estimate = run ? runEstimateOf(db, run.key) : undefined
  if (values.json && collection) {
    console.log(JSON.stringify({
      ...summary, collection: { collectedAt: collection.collectedAt, available: !!summary, fromRecord, gaps: collection.gaps,
        ...(collection.unrecognisedLines ? { unrecognisedLines: collection.unrecognisedLines } : {}) },
      ...(estimate && { estimate }),
    }, null, 2))
    if (!summary) process.exitCode = 1
    return
  }
  if (!summary?.rows.length) {
    console.error(`reviewkit status: usage unavailable for ${run?.id ?? describeTarget(key)}. ${collection?.gaps.join(' ') ?? 'No attributable host token records were found.'}`)
    process.exitCode = 1
    db.close()
    return
  }
  const own = run ? usageOf(db, run.key) : undefined
  const level = workspace?.depth?.level ?? own?.level
  const diffBytes = run?.config?.diffBytes ?? workspace?.diffBytes ?? own?.diffBytes
  const comparison = level && diffBytes !== undefined ? { level, diffBytes, history: usageHistory(db, repo, number), estimate: estimate ?? workspace?.estimate } : undefined
  if (values.json) console.log(JSON.stringify(summary, null, 2))
  else if (values.line) console.log(formatLine(summary, comparison) + (fromRecord ? ` From the record of ${collection.collectedAt}.` : ''))
  else {
    console.log(formatTable(summary, comparison))
    if (fromRecord) console.log(`From the record of ${collection.collectedAt}; live logs were missing or incomplete.`)
    collection?.gaps.forEach((gap) => console.log(gap))
  }
}

