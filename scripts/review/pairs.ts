/**
 * `compare --pairs` (#149, step 4): the counterfactual stage yield can't
 * give. Runs of the same head, reviewed twice at different levels or with a
 * stage turned on and off, are paired, and each pair says per stage what one
 * run spent and found that the other didn't. Pairs are then added up by what
 * they vary, so "Standard vs Deep" or "nearby off vs on" reads over every
 * such pair.
 *
 * Built from the stats export's runs (stats-export.ts), so its tokens, time
 * and findings agree with stage yield. Read-only: only measured runs (usage
 * and statuses recorded) are paired, and nothing is collected here.
 */
import { describeTarget, prKey } from './target'
import { matchFindings } from './fingerprint'
import { inputOf } from './logs'
import { countsAsReview, inLevelOrder } from './profiles'
import { skipKind } from './skip-reasons'
import type { StatsFinding, StatsRun } from './stats-export'
import { byStage, trackOutcomes } from './stage-yield'

export interface PairSide {
  run: string
  level: string
  /** Every stage's input tokens. */
  inputTokens: number
  /** The automated review's wall time (compare.ts `reviewTiming`); null when a stage's timing is missing. */
  automatedMs: number | null
  findings: number
  accepted: number
}

export interface PairStageSide {
  /** `done`, `skipped: <kind>`, another recorded state, or `absent` when the run has no row for it. */
  state: string
  inputTokens: number
  elapsedMs: number | null
  /** Findings whose recorded stages include this one. */
  findings: number
  /** Findings that the other run of the pair did not raise, with this stage among theirs. */
  onlyHere: number
  /** Of those, accepted. */
  onlyHereAccepted: number
}

export interface RunPair {
  repository: string
  target: string
  head: string
  /** What the pair varies: `level <a>→<b>`, a stage setting turned on, `other settings`, or `repeat`. */
  varies: string
  /** The run with the lower level or the setting off; for a repeat, the earlier. */
  a: PairSide
  b: PairSide
  /** Findings only one run raised, matched by fingerprint (fingerprint.ts), and how many of those were accepted. */
  onlyA: { findings: number; accepted: number }
  onlyB: { findings: number; accepted: number }
  stages: { stage: string; a: PairStageSide; b: PairStageSide }[]
}

export interface PairTotals {
  varies: string
  pairs: number
  a: { inputTokens: number; automatedMs: number | null; findings: number; accepted: number }
  b: { inputTokens: number; automatedMs: number | null; findings: number; accepted: number }
  onlyA: { findings: number; accepted: number }
  onlyB: { findings: number; accepted: number }
  /** Per stage, summed over the pairs: tokens, time, findings and what each side alone raised. */
  stages: { stage: string; a: StageTotals; b: StageTotals }[]
}

interface StageTotals { inputTokens: number; elapsedMs: number | null; findings: number; onlyHere: number; onlyHereAccepted: number; skipped: number }

export interface Pairs {
  /** Measured runs that share a head with another measured run. */
  paired: number
  /** Heads reviewed more than once where fewer than two runs were measured: they can't be paired. */
  unmeasured: number
  pairs: RunPair[]
  byVariation: PairTotals[]
}

const targetOf = (run: StatsRun) => run.target ?? (run.pr === null ? '' : prKey(run.pr))

/** What two runs of one head differ in, ordered so the run with less (lower level, setting off) comes first. */
function variation(x: StatsRun, y: StatsRun): { varies: string; a: StatsRun; b: StatsRun } {
  if (x.level !== y.level) {
    const [a, b] = inLevelOrder([x, y])
    return { varies: `level ${a.level}→${b.level}`, a, b }
  }
  // A setting is on only when it says true: one a run's version didn't have yet reads as off, not as a change.
  const on = (run: StatsRun, key: string) => (run.settings?.stages as Record<string, unknown> | undefined)?.[key] === true
  const keys = [...new Set([...Object.keys(x.settings?.stages ?? {}), ...Object.keys(y.settings?.stages ?? {})])].sort()
  const toggled = keys.filter((key) => on(x, key) !== on(y, key))
  if (toggled.length) {
    // The run with the first differing setting off comes first.
    const [a, b] = on(x, toggled[0]) ? [y, x] : [x, y]
    return { varies: toggled.map((key) => `${key} ${on(a, key) ? 'on' : 'off'}→${on(b, key) ? 'on' : 'off'}`).join(', '), a, b }
  }
  const [a, b] = x.startedAt <= y.startedAt ? [x, y] : [y, x]
  const rest = (run: StatsRun) => {
    const { stages: _stages, ...others } = run.settings ?? {}
    return stable(others)
  }
  return { varies: rest(x) === rest(y) ? 'repeat' : 'other settings', a, b }
}

/** JSON with object keys sorted, so key order never reads as a difference. */
const stable = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([p], [q]) => p.localeCompare(q))) : v)

const matchable = (finding: StatsFinding) => ({
  ...finding, path: finding.path ?? undefined, quote: finding.quote ?? undefined,
  startLine: finding.startLine ?? undefined, endLine: finding.endLine ?? undefined,
})

export function runPairs(all: StatsRun[]): Pairs {
  const runs = all.filter((run) => countsAsReview({ config: run.settings }))
  // Accepted as stage yield counts it: each track's latest decision and resolution across every run in view.
  const { accepted } = trackOutcomes(runs)
  const groups = new Map<string, StatsRun[]>()
  for (const run of runs) {
    // Same head, base, kind and scope: only then does a difference come from the level or settings.
    const key = JSON.stringify([run.repository, targetOf(run), run.head, run.base, run.incremental, run.scope?.expectedPaths ?? null])
    groups.set(key, [...groups.get(key) ?? [], run])
  }
  const pairs: RunPair[] = []
  let paired = 0
  let unmeasured = 0
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const measured = group.filter((run) => run.usage && run.outcomes && run.findings)
    if (measured.length < 2) {
      unmeasured++
      continue
    }
    paired += measured.length
    for (let i = 0; i < measured.length; i++) {
      for (let j = i + 1; j < measured.length; j++) pairs.push(pairOf(measured[i], measured[j], accepted))
    }
  }
  pairs.sort((p, q) => p.varies.localeCompare(q.varies) || p.repository.localeCompare(q.repository) || p.target.localeCompare(q.target) || p.a.run.localeCompare(q.a.run))
  return { paired, unmeasured, pairs, byVariation: totals(pairs) }
}

function pairOf(x: StatsRun, y: StatsRun, accepted: (run: StatsRun, finding: StatsFinding) => boolean): RunPair {
  const { varies, a, b } = variation(x, y)
  const items = (run: StatsRun) => run.findings!.items
  const { added, removed } = matchFindings(items(a).map(matchable), items(b).map(matchable))
  const onlyA = new Set(removed.map(({ findingId }) => findingId))
  const onlyB = new Set(added.map(({ findingId }) => findingId))
  const side = (run: StatsRun): PairSide => ({
    run: run.id, level: run.level,
    inputTokens: run.usage!.rows.reduce((sum, row) => sum + inputOf(row.tokens), 0),
    automatedMs: run.timing.automatedMs,
    findings: items(run).length,
    accepted: items(run).filter((f) => accepted(run, f)).length,
  })
  const only = (run: StatsRun, ids: Set<string>) => {
    const found = items(run).filter((f) => ids.has(f.findingId))
    return { findings: found.length, accepted: found.filter((f) => accepted(run, f)).length }
  }
  const names = new Set<string>()
  for (const run of [a, b]) {
    for (const { stage } of run.stages) names.add(stage)
    for (const { stage } of run.usage!.rows) names.add(stage)
  }
  const stageSide = (run: StatsRun, stage: string, ids: Set<string>): PairStageSide => {
    const row = run.stages.find((s) => s.stage === stage)
    const raised = items(run).filter((f) => f.stages?.includes(stage))
    const alone = raised.filter((f) => ids.has(f.findingId))
    return {
      state: !row ? 'absent' : row.state === 'skipped' ? `skipped: ${skipKind(row.reason)}` : row.state,
      inputTokens: run.usage!.rows.filter((r) => r.stage === stage).reduce((sum, r) => sum + inputOf(r.tokens), 0),
      // A stage that didn't run took no time; one that ran without recorded times is unknown.
      elapsedMs: !row || row.state === 'skipped' ? 0 : row.elapsedMs ?? null,
      findings: raised.length,
      onlyHere: alone.length,
      onlyHereAccepted: alone.filter((f) => accepted(run, f)).length,
    }
  }
  return {
    repository: a.repository, target: targetOf(a), head: a.head, varies,
    a: side(a), b: side(b), onlyA: only(a, onlyA), onlyB: only(b, onlyB),
    stages: [...names].sort(byStage).map((stage) => ({ stage, a: stageSide(a, stage, onlyA), b: stageSide(b, stage, onlyB) })),
  }
}

const addMs = (sum: number | null, ms: number | null) => ms === null ? sum : (sum ?? 0) + ms

function totals(pairs: RunPair[]): PairTotals[] {
  const byVariation = new Map<string, PairTotals>()
  const zero = () => ({ inputTokens: 0, automatedMs: null, findings: 0, accepted: 0 })
  const stageZero = (): StageTotals => ({ inputTokens: 0, elapsedMs: null, findings: 0, onlyHere: 0, onlyHereAccepted: 0, skipped: 0 })
  for (const pair of pairs) {
    const entry = byVariation.get(pair.varies) ?? {
      varies: pair.varies, pairs: 0, a: zero(), b: zero(), onlyA: { findings: 0, accepted: 0 }, onlyB: { findings: 0, accepted: 0 }, stages: [],
    }
    byVariation.set(pair.varies, entry)
    entry.pairs++
    // Time is summed only over pairs where both runs have it, so A and B cover the same pairs.
    const timed = pair.a.automatedMs !== null && pair.b.automatedMs !== null
    for (const side of ['a', 'b'] as const) {
      const sum = entry[side]
      const from = pair[side]
      sum.inputTokens += from.inputTokens
      if (timed) sum.automatedMs = addMs(sum.automatedMs, from.automatedMs)
      sum.findings += from.findings
      sum.accepted += from.accepted
    }
    for (const side of ['onlyA', 'onlyB'] as const) {
      entry[side].findings += pair[side].findings
      entry[side].accepted += pair[side].accepted
    }
    for (const { stage, a, b } of pair.stages) {
      let row = entry.stages.find((s) => s.stage === stage)
      if (!row) entry.stages.push(row = { stage, a: stageZero(), b: stageZero() })
      const stageTimed = a.elapsedMs !== null && b.elapsedMs !== null
      for (const [sum, from] of [[row.a, a], [row.b, b]] as const) {
        sum.inputTokens += from.inputTokens
        if (stageTimed) sum.elapsedMs = addMs(sum.elapsedMs, from.elapsedMs)
        sum.findings += from.findings
        sum.onlyHere += from.onlyHere
        sum.onlyHereAccepted += from.onlyHereAccepted
        if (from.state.startsWith('skipped')) sum.skipped++
      }
    }
  }
  for (const entry of byVariation.values()) entry.stages.sort((p, q) => byStage(p.stage, q.stage))
  return [...byVariation.values()].sort((p, q) => p.varies.localeCompare(q.varies))
}

/** The text `compare --pairs` prints: one table per variation, then its pairs. */
export function pairsText(result: Pairs, tokens: (n: number) => string): string[] {
  if (!result.pairs.length) {
    return [`No head was reviewed twice by measured runs${result.unmeasured ? ` (${result.unmeasured} reviewed twice without usage or statuses recorded for both)` : ''}. Review a head again at another level, or with a stage turned on or off, then finish both runs.`]
  }
  const minutes = (ms: number | null) => ms === null ? 'n/a' : `${Math.round(ms / 60_000)}m`
  const lines = [`${result.pairs.length} pair${result.pairs.length === 1 ? '' : 's'} over ${result.paired} measured runs of heads reviewed more than once${result.unmeasured ? `; ${result.unmeasured} head${result.unmeasured === 1 ? '' : 's'} left out for missing usage or statuses` : ''}.`,
    'A is the run with the lower level or the setting off. Only A / only B: findings the other run did not raise (accepted in brackets).']
  for (const total of result.byVariation) {
    lines.push('', `${total.varies}: ${total.pairs} pair${total.pairs === 1 ? '' : 's'}`,
      `  input A ${tokens(total.a.inputTokens)} · B ${tokens(total.b.inputTokens)}; time A ${minutes(total.a.automatedMs)} · B ${minutes(total.b.automatedMs)}; ` +
      `findings A ${total.a.findings} (${total.a.accepted}) · B ${total.b.findings} (${total.b.accepted}); only A ${total.onlyA.findings} (${total.onlyA.accepted}) · only B ${total.onlyB.findings} (${total.onlyB.accepted})`,
      ['  STAGE', 'A INPUT', 'B INPUT', 'A TIME', 'B TIME', 'A FINDINGS', 'B FINDINGS', 'ONLY A', 'ONLY B', 'A SKIPPED', 'B SKIPPED'].join('\t'))
    for (const { stage, a, b } of total.stages) {
      lines.push([`  ${stage}`, tokens(a.inputTokens), tokens(b.inputTokens), minutes(a.elapsedMs), minutes(b.elapsedMs), a.findings, b.findings,
        `${a.onlyHere} (${a.onlyHereAccepted})`, `${b.onlyHere} (${b.onlyHereAccepted})`, a.skipped, b.skipped].join('\t'))
    }
    for (const pair of result.pairs.filter((p) => p.varies === total.varies)) {
      lines.push(`  ${pair.a.run} vs ${pair.b.run} (${pair.target ? describeTarget(pair.target) : pair.repository} at ${pair.head.slice(0, 12)})`)
    }
  }
  return lines
}
