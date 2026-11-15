import { readFileSync } from 'node:fs'
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util'
import { usageError, type Args } from './args'
import type { Review } from './check-review'
import { repoRoot } from './run-context'
import { parseRunId, type StageRow } from './runs'
import { getRun, openRepoDb, reviewRecordOf, stagesOf, usageCollectionOf, type Db, type Run } from './state'
import { collectUsage, formatTable, recordCollection, type Tokens, type UsageCollection, type UsageSummary } from './usage'
import { knownModel } from './verification'

type TimedStage = Pick<StageRow, 'state'> & { stage: string; startedAt: string | null; endedAt: string | null }

export function reviewTiming(stages: TimedStage[]) {
  const missing: string[] = []
  const spans = new Map<string, { start: number; end: number }>()
  for (const { stage, state, startedAt, endedAt } of stages) {
    if ((state === 'skipped' && !startedAt) || state === 'pending') continue
    const start = Date.parse(startedAt ?? '')
    const end = Date.parse(endedAt ?? '')
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || state === 'skipped') {
      missing.push(stage)
      continue
    }
    spans.set(stage, { start, end })
  }

  const automated = [...spans].filter(([stage]) => stage !== 'handoff' && stage !== 'finish').map(([, span]) => span)
  // Integrate the number of active stages along the timeline. Count each
  // millisecond once even when three or more stages overlap.
  const events = automated.flatMap(({ start, end }) => [{ at: start, delta: 1 }, { at: end, delta: -1 }])
    .sort((a, b) => a.at - b.at)
  let active = 0
  let union = 0
  let concurrent = 0
  let previous = events[0]?.at ?? 0
  for (const { at, delta } of events) {
    if (active > 0) union += at - previous
    if (active > 1) concurrent += at - previous
    previous = at
    active += delta
  }
  const handoff = spans.get('handoff')
  const finish = spans.get('finish')
  const ready = handoff ?? spans.get('report')
  return {
    automatedMs: automated.length ? union : null,
    concurrentMs: automated.length ? concurrent : null,
    handoffMs: handoff ? handoff.end - handoff.start : null,
    beforeFinishMs: ready && finish && finish.start >= ready.end ? finish.start - ready.end : null,
    finishMs: finish ? finish.end - finish.start : null,
    missing,
    stages: [...spans].map(([stage, { start, end }]) => ({ stage, elapsedMs: end - start })),
  }
}

type ComparableFinding = {
  findingId: string
  rule: string
  path?: string
  quote?: string
  startLine?: number
  endLine?: number
  evidence?: { text: string }
}

const normalize = (text?: string) => text?.trim().replace(/\s+/g, ' ')
const fingerprint = (finding: ComparableFinding) =>
  JSON.stringify(finding.path
    ? [finding.rule, finding.path, normalize(finding.quote)]
    : [finding.rule, normalize(finding.evidence?.text)])

export function compareFindings<T extends ComparableFinding>(before: T[], after: T[]) {
  const remaining = new Set(after)
  const matched: { before: T; after: T; changed: boolean }[] = []
  const removed: T[] = []
  for (const finding of before) {
    const candidates = [...remaining].filter((candidate) => fingerprint(candidate) === fingerprint(finding))
    // Repeated code can have the same quote. Prefer a matching range and
    // leave ambiguous findings unmatched when the ranges have moved.
    const atRange = candidates.filter((candidate) => candidate.startLine === finding.startLine && candidate.endLine === finding.endLine)
    const match = atRange.length === 1 ? atRange[0] : candidates.length === 1 &&
      before.filter((candidate) => fingerprint(candidate) === fingerprint(finding)).length === 1 ? candidates[0] : undefined
    if (!match) {
      removed.push(finding)
      continue
    }
    remaining.delete(match)
    const { findingId: _before, ...previousFields } = finding
    const { findingId: _after, ...currentFields } = match
    matched.push({ before: finding, after: match, changed: !isDeepStrictEqual(previousFields, currentFields) })
  }
  return { added: [...remaining], removed, matched }
}

type Rates = { currency: string; source: string; asOf: string; models: Record<string, Tokens> }
const tokenKinds = ['input', 'cacheWrite', 'cacheRead', 'output'] as const

function ratesFrom(path: string): Rates {
  const data = JSON.parse(readFileSync(path, 'utf8')) as Partial<Rates> | null
  const date = data?.asOf && Date.parse(data.asOf)
  if (!data || typeof data.currency !== 'string' || !/^[A-Z]{3}$/.test(data.currency) ||
      typeof data.source !== 'string' || !data.source.trim() || typeof data.asOf !== 'string' ||
      typeof date !== 'number' || !Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== data.asOf ||
      !data.models || typeof data.models !== 'object' || Array.isArray(data.models) ||
      !Object.entries(data.models).length || Object.values(data.models).some((rates) =>
        !rates || tokenKinds.some((kind) => !Number.isFinite(rates[kind]) || rates[kind] < 0))) {
    throw new Error('rates need a currency code, source, asOf date (YYYY-MM-DD), and nonnegative per-million token rates for each model and token category')
  }
  return data as Rates
}

export function estimateCost(summary: UsageSummary | null, rates: Rates) {
  if (!summary?.rows.length) return { amount: null, missingModels: [] }
  let amount = 0
  const missing = new Set<string>()
  for (const { model, tokens } of summary.rows) {
    if (!knownModel(model) || !Object.hasOwn(rates.models, model)) {
      missing.add(model || 'unknown')
      continue
    }
    for (const kind of tokenKinds) amount += tokens[kind] / 1_000_000 * rates.models[model][kind]
  }
  return { amount: missing.size || !Number.isFinite(amount) ? null : amount, missingModels: [...missing].sort() }
}

function predatesFinish(run: Run, usage: UsageCollection, stages: ReturnType<typeof stagesOf>): boolean {
  if (run.state !== 'finished') return false
  if (usage.phase) return usage.phase === 'draft'
  // Older records only have a timestamp. Finish records usage before marking done.
  const closeout = stages.find(({ stage }) => stage === 'finish')?.startedAt ?? run.finishedAt
  return closeout !== null && usage.collectedAt < closeout
}

interface RunSnapshot {
  run: Run
  review?: Review
  stages: ReturnType<typeof stagesOf>
  usage?: UsageCollection
}

function describeRun({ run, review, stages, usage: stored }: RunSnapshot, rates?: Rates) {
  const usage = stored && predatesFinish(run, stored, stages)
    ? { ...stored, gaps: [...stored.gaps, 'Saved usage was collected before closeout.'] }
    : stored ?? null
  return {
    id: run.id, pr: run.pr, base: run.base, mergeBase: run.mergeBase, head: run.head, level: run.level,
    scope: run.scope ?? null, incremental: run.incremental, previous: run.previous, mode: run.mode,
    phase: review?.phase ?? (run.state === 'finished' ? 'final' : 'draft'),
    version: run.config?.version ?? review?.verdict.producedBy.version ?? null, config: run.config ?? null,
    stages: stages.map(({ stage, state, reason, model }) => ({ stage, state, reason, model })),
    timing: reviewTiming(stages), usage,
    ...(rates && { cost: estimateCost(usage?.summary ?? null, rates) }),
    findings: review?.findings ?? null,
  }
}

type RunDetails = ReturnType<typeof describeRun>
function differences(before: RunDetails, after: RunDetails): string[] {
  const fields = ['pr', 'base', 'mergeBase', 'head', 'scope', 'incremental', 'previous', 'level', 'mode', 'phase', 'version'] as const
  const warnings = fields.filter((key) => !isDeepStrictEqual(before[key], after[key])).map((key) => `Different ${key}.`)
  if (!before.config || !after.config) warnings.push('Run settings or version may be unavailable.')
  else {
    const { host, subagents, stages, models, diffBytes } = before.config
    const next = after.config
    if (host === null || next.host === null) warnings.push('Host unavailable for at least one run.')
    if (host && next.host && host !== next.host) warnings.push('Different hosts.')
    if (diffBytes !== next.diffBytes) warnings.push('Different diff sizes.')
    if (subagents !== next.subagents || !isDeepStrictEqual(stages, next.stages) ||
        (host && next.host && !isDeepStrictEqual(models[host], next.models[next.host]))) {
      warnings.push('Different settings or configured models.')
    }
    if (!isDeepStrictEqual(before.config.budget ?? null, next.budget ?? null)) warnings.push('Different review budgets or investigation limits.')
  }
  if (!isDeepStrictEqual(before.stages, after.stages)) warnings.push('Different recorded stage outcomes or models.')
  const loggedModels = (run: RunDetails) => [...new Set(run.usage?.summary?.rows.map(({ agent, model }) => `${agent}/${model}`))].sort()
  if (!isDeepStrictEqual(loggedModels(before), loggedModels(after))) warnings.push('Different models in collected usage.')
  return warnings
}

const ms = (value: number | null) => value === null ? 'unavailable' : `${(value / 1000).toFixed(3)}s`
const findingLabel = (finding: Review['findings'][number]) => {
  const location = 'path' in finding ? `${finding.path}:${finding.startLine} ${JSON.stringify(finding.quote)}` : ''
  const verification = 'verification' in finding ? finding.verification?.outcome : undefined
  return `[${finding.category}, ${finding.risk}${verification ? `, ${verification}` : ''}] ${finding.rule} ${location}`.trimEnd()
}

export function main({ positionals, values }: Args): void {
  const [left, right] = positionals
  if (positionals.length !== 2 || !parseRunId(left) || !parseRunId(right)) {
    usageError('usage: reviewkit compare <before-run> <after-run> [--rates <file>] [--json]')
  }
  const rates = typeof values.rates === 'string' ? ratesFrom(values.rates) : undefined
  const { db, repo } = openRepoDb(repoRoot())
  try {
    const load = (id: string): RunSnapshot => {
      const run = getRun(db, repo, id)
      if (!run) throw new Error(`no run ${id} in this repository; reviewkit runs lists finished runs`)
      const stages = stagesOf(db, run.key)
      if (run.state !== 'finished' && (run.state !== 'active' || run.headlessLeaseUntil !== undefined ||
          !stages.some(({ stage, state }) => stage === 'report' && state === 'done'))) {
        throw new Error(`run ${id} has no completed review`)
      }
      return { run, stages, review: reviewRecordOf(db, run.key)?.review, usage: usageCollectionOf(db, run.key) }
    }
    db.exec('BEGIN')
    const first = load(left)
    const second = left === right ? first : load(right)
    db.exec('COMMIT')
    for (const snapshot of new Set([first, second])) {
      const { run, stages, usage } = snapshot
      if (!usage?.summary || predatesFinish(run, usage, stages)) {
        snapshot.usage = recordCollection(db, run, collectUsage(db, run, stages), { trainEstimate: run.state === 'finished' })
      }
    }
    const before = describeRun(first, rates)
    const after = describeRun(second, rates)
    const warnings = differences(before, after)
    const findings = before.findings && after.findings ? compareFindings(before.findings, after.findings) : null
    if (values.json) {
      console.log(JSON.stringify({ before, after, warnings, findings, rates: rates ?? null }, null, 2))
      return
    }

    const lines = [...warnings.map((warning) => `Compare with care: ${warning}`)]
    if (rates) {
      lines.push(`API-equivalent estimate in ${rates.currency} at rates supplied by ${rates.source} (${rates.asOf}). Subscription charges are outside this estimate.`)
      lines.push(`Rates per million tokens: ${JSON.stringify(rates.models)}`)
    }
    for (const run of [before, after]) {
      lines.push('', `${run.id} · PR #${run.pr} · ${run.level} ${run.incremental ? `incremental from ${run.previous ?? 'unknown'}` : 'full'} · ${run.mode} ${run.phase} · ReviewKit ${run.version ?? 'unknown'}`)
      lines.push(`  base ${run.base} · merge base ${run.mergeBase} · head ${run.head}`)
      lines.push(`  Run settings: ${run.config ? JSON.stringify(run.config) : 'unavailable'}`)
      lines.push(`  Expected scope: ${run.scope ? JSON.stringify(run.scope.expectedPaths) : 'unavailable'}`)
      lines.push(`  Stages: ${run.stages.map(({ stage, state, model }) => `${stage} ${state}${model ? ` (${model})` : ''}`).join(', ')}`)
      const { automatedMs, concurrentMs, handoffMs, beforeFinishMs, finishMs, missing } = run.timing
      lines.push(`  Automated review ${ms(automatedMs)} (concurrent ${ms(concurrentMs)}); handoff stage ${ms(handoffMs)}; gap before finish ${ms(beforeFinishMs)}; finish stage ${ms(finishMs)}`)
      if (missing.length) lines.push(`  Timing missing for ${missing.join(', ')}`)
      if (run.usage?.summary) lines.push(formatTable(run.usage.summary))
      else lines.push(`  Recorded usage unavailable. If host logs become available, run reviewkit usage ${run.id} --record.`)
      run.usage?.gaps.forEach((gap) => lines.push(`  ${gap}`))
      if (run.cost) {
        const { amount, missingModels } = run.cost
        lines.push(`  API-equivalent estimate: ${amount === null ? 'unavailable' : `${amount.toFixed(6)} ${rates?.currency} for recorded tokens`}`)
        if (missingModels.length) lines.push(`  Missing rates or attribution: ${missingModels.join(', ')}`)
      }
    }
    if (findings) {
      lines.push('', 'Finding changes (assess usefulness and correctness by hand)')
      findings.added.forEach((finding) => lines.push(`+ ${findingLabel(finding)}`))
      findings.removed.forEach((finding) => lines.push(`- ${findingLabel(finding)}`))
      findings.matched.filter(({ changed }) => changed).forEach(({ before, after }) =>
        lines.push(`~ ${findingLabel(before)} → ${findingLabel(after)}`, `    Evidence: ${JSON.stringify(before.evidence)} → ${JSON.stringify(after.evidence)}`))
      lines.push(`  ${findings.matched.filter(({ changed }) => !changed).length} matched without changes`)
    } else lines.push('', 'Finding differences unavailable: at least one run has no stored structured review.')
    console.log(stripVTControlCharacters(lines.join('\n')))
  } finally {
    db.close()
  }
}
