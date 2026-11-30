/**
 * What each stage finds per token spent, per review level: the measurement for
 * deciding what a level keeps (docs/review-comparison.md). Computed from the
 * stats export's runs (stats-export.ts), so `status --json`, its summary and the
 * TUI agree.
 *
 * A finding is *produced* by the run whose lifecycle status for it is `new`,
 * and by the stages its review recorded in `sourceStages`. A finding decided
 * on at finish and then removed from the final review still counts (the
 * run's `withdrawnFindings`), under `unattributed`: its stages went with the
 * replaced review. Its outcome is its
 * track's latest state across the runs in view:
 *
 *   dismissed   the latest decision is dismissed
 *   accepted    otherwise filed, or resolved by a later head (fixed)
 *   open        neither yet
 *
 * Only *measured* runs count: finished runs with a usage record and finding
 * statuses. Tokens come from their usage rows; findings from their `new`
 * findings. A finding without recorded stages counts under `unattributed`,
 * never under a guessed stage, and that row has no tokens. Testing runs
 * (testing.ts) look for no findings and are left out.
 *
 * To answer whether a stage can be merged or skipped more often (#149), each
 * row also has what the stage alone raised (`uniqueFindings`, `uniqueAccepted`:
 * findings whose only recorded stage it is), the Blockers and Should fix it
 * raised, its summed wall time, and its skips by kind (skip-reasons.ts). A
 * skip of a stage the level never has (Standard's nearby) is not counted.
 * Where the run recorded its timings (#152), each row also has `timeMs`, its
 * time over every attempt (the last attempt's where attempts weren't
 * recorded), and on the setup row run start's; `setupMs`, run start's time on
 * the setup row; and `scriptMs`, the script work recorded under the stage.
 * `elapsedMs` keeps its meaning: the last attempt's time, none on setup.
 */
import type { StatsRun } from './stats-export'
import { countsAsReview, levelHasStage } from './profiles'
import { inputOf } from './logs'
import { STAGES } from './attribution'
import { skipKind, type SkipKind } from './skip-reasons'
import type { AuditOutputs, PlanOutputs } from './stage-outputs'

export const UNATTRIBUTED = 'unattributed'

export interface YieldCounts {
  findings: number
  filed: number
  resolved: number
  /** Filed or resolved, and not dismissed. */
  accepted: number
  dismissed: number
  open: number
  /** The verifier's outcome at the run that produced the finding. */
  confirmed: number
  disputed: number
  /** Findings whose only recorded stage is this one: what the stage adds that no other raised. Never counted under `unattributed`; in the total, findings with exactly one stage. */
  uniqueFindings: number
  /** Of `uniqueFindings`, those accepted. */
  uniqueAccepted: number
  /** By category. A finding withdrawn at finish has none and counts in neither. */
  blockers: number
  shouldFix: number
}

export interface YieldRow extends YieldCounts {
  /** A usage stage (attribution.ts), or `unattributed`. */
  stage: string
  /** Measured runs at this level where the stage used tokens or produced a finding. */
  runs: number
  /** Uncached input, cache writes and cache reads. Null when no usage was attributed to the stage, and always for `unattributed`. */
  inputTokens: number | null
  /** accepted / (inputTokens / 1000); null without input tokens. */
  acceptedPer1kInputTokens: number | null
  /** The stage's wall time summed over the measured runs at this level that recorded it; null when none did. In the total, every stage's, so stages that overlapped count twice. */
  elapsedMs: number | null
  /**
   * The stage's time over all its attempts, failed ones included (#152), where
   * the run recorded them, else its last attempt's (`elapsedMs`); on the setup
   * row, run start's. Summed over those runs; null when none recorded any. The
   * time to read next to `inputTokens`, which also cover every attempt.
   */
  timeMs: number | null
  /** On the setup row, and in the total: run start's time summed over the runs that recorded it (#152). Null elsewhere. */
  setupMs: number | null
  /**
   * Script work recorded under the stage (submit's render and checks, closeout's
   * usage read under finish), summed over those runs; null when none recorded it.
   * In the total, all script work, including the budget checkpoint's usage reads between stages.
   */
  scriptMs: number | null
  /** How often the stage was skipped on those runs, by kind of reason. Kinds with no skip are left out. */
  skipped: Partial<Record<SkipKind, number>>
  /**
   * On the plan and audit rows only: what they produced (stage-outputs.ts),
   * summed over the measured runs that recorded it. Each count sums the runs
   * where it was known; `runs` is how many recorded any.
   */
  outputs?: OutputTotals
}

export interface OutputTotals {
  runs: number
  /** How many of those runs each count is summed over, where fewer than `runs` knew it. */
  known?: Partial<Record<'casesPlanned' | 'highRiskCases' | 'casesMapped' | 'casesAssessed' | 'untestedHighRisk' | 'revertTests', number>>
  casesPlanned?: number
  highRiskCases?: number
  casesMapped?: number
  casesAssessed?: number
  untestedHighRisk?: number
  /** The revert check's tests by verdict. */
  revertTests?: Record<string, number>
}

/** Add one run's recorded outputs to a row's totals; null counts are unknown and left out. */
function addOutputs(totals: OutputTotals | undefined, outputs: PlanOutputs | AuditOutputs): OutputTotals {
  const next: OutputTotals = totals ?? { runs: 0 }
  next.runs++
  for (const [key, value] of Object.entries(outputs) as [keyof OutputTotals, unknown][]) {
    if (key === 'revertTests') {
      if (!value) continue
      next.known = { ...next.known, revertTests: (next.known?.revertTests ?? 0) + 1 }
      next.revertTests ??= {}
      for (const [verdict, n] of Object.entries(value as Record<string, number>)) next.revertTests[verdict] = (next.revertTests[verdict] ?? 0) + n
    } else if (typeof value === 'number' && key !== 'runs' && key !== 'known') {
      next[key] = (next[key] ?? 0) + value
      next.known = { ...next.known, [key]: (next.known?.[key] ?? 0) + 1 }
    }
  }
  return next
}

/** The totals as stats exports them: `known` only lists counts some recorded runs lacked. */
function finishOutputs(totals: OutputTotals): OutputTotals {
  const partial = Object.entries(totals.known ?? {}).filter(([, n]) => n !== totals.runs)
  const { known: _known, ...rest } = totals
  return partial.length ? { ...rest, known: Object.fromEntries(partial) } : rest
}

export interface StageYield {
  runs: {
    measured: number
    /** Finished runs with statuses but no usage record. */
    noUsage: number
    /** Finished runs that predate finding statuses: their outcomes are unknown. */
    noStatuses: number
  }
  levels: {
    level: string
    /** Every finding once, however many stages raised it. */
    total: Omit<YieldRow, 'stage'>
    stages: YieldRow[]
  }[]
}

/** Usage stages (attribution.ts) in workflow order, then any other name by name, then `unattributed`: a sort comparator. */
export function byStage(a: string, b: string): number {
  const order = (stage: string) => {
    const at = (STAGES as readonly string[]).indexOf(stage)
    return stage === UNATTRIBUTED ? STAGES.length + 1 : at < 0 ? STAGES.length : at
  }
  return order(a) - order(b) || a.localeCompare(b)
}

const zero = (): YieldCounts => ({
  findings: 0, filed: 0, resolved: 0, accepted: 0, dismissed: 0, open: 0, confirmed: 0, disputed: 0, uniqueFindings: 0, uniqueAccepted: 0, blockers: 0, shouldFix: 0,
})
interface Extra { elapsed: number | null; time: number | null; setup: number | null; script: number | null; skipped: Partial<Record<SkipKind, number>> }
const addTo = (extra: Extra, field: 'elapsed' | 'time' | 'setup' | 'script', ms: number | null | undefined) => {
  if (ms !== null && ms !== undefined) extra[field] = (extra[field] ?? 0) + ms
}
const addElapsed = (extra: Extra, ms: number | null) => addTo(extra, 'elapsed', ms)
const noTime = () => ({ elapsed: null, time: null, setup: null, script: null })
const rate = (accepted: number, input: number | null) => input ? Math.round((accepted / (input / 1000)) * 1e4) / 1e4 : null

interface Track { decision: 'filed' | 'dismissed' | null; resolved: boolean }

/** The final review's findings, then those the reviewer decided on and removed from it, which the lifecycle still counts as raised. */
const raisedBy = (run: StatsRun) => [...run.findings?.items ?? [], ...run.withdrawnFindings ?? []]

/**
 * Each finding track's latest decision and resolution over `runs` (oldest
 * first), and whether a finding a run raised counts as accepted: filed, or
 * resolved by a later head, and not dismissed. `compare --pairs` counts with it too.
 */
export function trackOutcomes(runs: StatsRun[]): { trackOf: (run: StatsRun, track: string) => Track | undefined; accepted: (run: StatsRun, item: { track?: string | null }) => boolean } {
  const tracks = new Map<string, Track>()
  const key = (run: StatsRun, track: string) => JSON.stringify([run.repository, run.target ?? run.pr, track])
  for (const run of runs) {
    for (const item of raisedBy(run)) {
      if (!item.track) continue
      const track = tracks.get(key(run, item.track)) ?? { decision: null, resolved: false }
      if (item.decision) track.decision = item.decision
      track.resolved = false
      tracks.set(key(run, item.track), track)
    }
    for (const { track } of run.resolvedFindings ?? []) {
      const entry = tracks.get(key(run, track)) ?? { decision: null, resolved: false }
      entry.resolved = true
      tracks.set(key(run, track), entry)
    }
  }
  const trackOf = (run: StatsRun, track: string) => tracks.get(key(run, track))
  const accepted = (run: StatsRun, item: { track?: string | null }) => {
    const track = item.track ? trackOf(run, item.track) : undefined
    return !!track && track.decision !== 'dismissed' && (track.decision === 'filed' || track.resolved)
  }
  return { trackOf, accepted }
}

export function stageYield(all: StatsRun[]): StageYield {
  const runs = all.filter((run) => countsAsReview({ config: run.settings }))
  // Each track's latest decision and resolution, over every run in view, oldest first.
  const { trackOf } = trackOutcomes(runs)

  const measured = runs.filter((run) => run.usage && run.outcomes)
  const levels = [...new Set(measured.map(({ level }) => level))].sort()
  return {
    runs: {
      measured: measured.length,
      noUsage: runs.filter((run) => !run.usage && run.outcomes).length,
      noStatuses: runs.filter((run) => !run.outcomes).length,
    },
    levels: levels.map((level) => {
      const atLevel = measured.filter((run) => run.level === level)
      const rows = new Map<string, YieldCounts & Extra & { runs: Set<string>; input: number | null; outputs?: OutputTotals }>()
      const row = (stage: string) => {
        const entry = rows.get(stage) ?? { ...zero(), runs: new Set<string>(), input: null, ...noTime(), skipped: {} }
        rows.set(stage, entry)
        return entry
      }
      const total: YieldCounts & Extra & { input: number } = { ...zero(), input: 0, ...noTime(), skipped: {} }
      for (const run of atLevel) {
        const id = `${run.repository} ${run.id}`
        for (const stage of ['plan', 'audit'] as const) {
          const outputs = run.stageOutputs?.[stage]
          if (outputs) row(stage).outputs = addOutputs(row(stage).outputs, outputs)
        }
        for (const { stage, state, reason, elapsedMs, attemptsMs } of run.stages ?? []) {
          // Every attempt's time where they were recorded, else the last attempt's (#152).
          const time = attemptsMs ?? (state === 'skipped' ? null : elapsedMs ?? null)
          if (time !== null) {
            addTo(row(stage), 'time', time)
            addTo(total, 'time', time)
          }
          if (state === 'skipped') {
            if (!levelHasStage(run.level, stage)) continue
            const kind = skipKind(reason)
            for (const counts of [row(stage), total]) counts.skipped[kind] = (counts.skipped[kind] ?? 0) + 1
          } else if (elapsedMs !== null && elapsedMs !== undefined) {
            addElapsed(row(stage), elapsedMs)
            addElapsed(total, elapsedMs)
          }
        }
        // Run start's time, on the setup row (#152).
        const setupMs = run.timing?.setupMs ?? null
        if (setupMs !== null) {
          for (const counts of [row('setup'), total]) {
            addTo(counts, 'setup', setupMs)
            addTo(counts, 'time', setupMs)
          }
        }
        for (const script of run.timings?.scripts ?? []) {
          if (script.stage) addTo(row(script.stage), 'script', script.elapsedMs)
          addTo(total, 'script', script.elapsedMs)
        }
        for (const usage of run.usage!.rows) {
          const entry = row(usage.stage)
          entry.input = (entry.input ?? 0) + inputOf(usage.tokens)
          entry.runs.add(id)
          total.input += inputOf(usage.tokens)
        }
        for (const item of raisedBy(run)) {
          if (item.status !== 'new' || !item.track) continue
          const track = trackOf(run, item.track)!
          const accepted = track.decision !== 'dismissed' && (track.decision === 'filed' || track.resolved)
          const unique = item.stages?.length === 1
          const add = (counts: YieldCounts) => {
            counts.findings++
            if (track.decision === 'filed') counts.filed++
            if (track.resolved) counts.resolved++
            if (track.decision === 'dismissed') counts.dismissed++
            else if (accepted) counts.accepted++
            else counts.open++
            if ('verification' in item && item.verification) counts[item.verification]++
            if (unique) {
              counts.uniqueFindings++
              if (accepted) counts.uniqueAccepted++
            }
            if ('category' in item && item.category === 'Blocker') counts.blockers++
            if ('category' in item && item.category === 'Should fix') counts.shouldFix++
          }
          add(total)
          const stages = item.stages?.length ? item.stages : [UNATTRIBUTED]
          for (const stage of stages) {
            const entry = row(stage)
            add(entry)
            entry.runs.add(id)
          }
        }
      }
      const { input, elapsed, time, setup, script, skipped, ...counts } = total
      return {
        level,
        total: { runs: atLevel.length, ...counts, inputTokens: input, acceptedPer1kInputTokens: rate(counts.accepted, input), elapsedMs: elapsed, timeMs: time, setupMs: setup, scriptMs: script, skipped },
        stages: [...rows].sort(([a], [b]) => byStage(a, b)).map(([stage, { runs: seen, input: tokens, elapsed: ms, time: timeMs, setup: setupMs, script: scriptMs, skipped: skips, outputs, ...rest }]) => ({
          stage, runs: seen.size, ...rest, inputTokens: tokens, acceptedPer1kInputTokens: rate(rest.accepted, tokens), elapsedMs: ms, timeMs, setupMs, scriptMs, skipped: skips,
          ...(outputs ? { outputs: finishOutputs(outputs) } : {}),
        })),
      }
    }),
  }
}
