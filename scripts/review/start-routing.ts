/**
 * The level a run starts at, and what it skips (#122, step 3). Routing itself
 * is depth.ts (chooseDepth) over routing-signals.ts (changeSignals); this
 * module feeds it what `run start` knows and records the outcome.
 *
 *   unitsTouched     the workspace units and shared paths the change touches
 *   routeRun         the level, and whether routing or an override chose it
 *   startSkips       the stages skipped from the start
 *   findEscalation   the Lite runs a full, deeper review follows (#97)
 *
 * All pure except workspacesTouched, which reads the inventories at head and base.
 */
import { chooseDepth, type ReviewLevel } from './depth'
import { liteRunsToEscalate, moveCoverage, unionCoverage, type Coverage, type Escalation, type EscalationCandidate, type RouteRecord } from './lite-misses'
import type { RenameGroup } from './mechanical'
import type { ChangeSignals } from './routing-signals'
import { plannedSkips, type Stage, type StagePlan } from './runs'
import type { EffectiveStage } from './settings'
import { sharedPaths, type SharedPath, type SharedPathRules } from './shared-paths'
import { discoverWorkspaces, workspaceFiles, workspaceUnit, type WorkspaceMap } from './workspaces'
import { HEADLESS_NO_PR_CODE, HEADLESS_PHASE_A } from './skip-reasons'

/** The workspace maps at head and, when a candidate is gone at head, at base. */
export interface TouchedWorkspaces {
  /** Paths present at head. */
  headPaths: Set<string>
  head: WorkspaceMap
  /** The same map as `head` when every candidate is still at head. */
  base: WorkspaceMap
}

/**
 * Read the workspace maps the candidates need: head's always, and base's only
 * when a candidate was deleted. The inventory is listed only when there are
 * candidates.
 */
export function workspacesTouched(root: string, candidates: string[], units: readonly string[] | undefined, head: string, base: string): TouchedWorkspaces {
  const headInventory = candidates.length ? workspaceFiles(root, head) : []
  const headMap = discoverWorkspaces(root, headInventory, units, head)
  const headPaths = new Set(headInventory)
  const baseMap = candidates.some((path) => !headPaths.has(path))
    ? discoverWorkspaces(root, workspaceFiles(root, base), units, base)
    : headMap
  return { headPaths, head: headMap, base: baseMap }
}

/**
 * The workspace units the candidates sit in, sorted, and the shared paths
 * among them, sorted by path. A deleted path is placed by base's map.
 */
export function unitsTouched(candidates: string[], workspaces: TouchedWorkspaces, rules: SharedPathRules): { units: string[]; shared: SharedPath[] } {
  const { headPaths, head, base } = workspaces
  const units = [...new Set(candidates.map((path) => workspaceUnit(path, headPaths.has(path) ? head : base)))].sort()
  const shared = [
    ...sharedPaths(candidates.filter((path) => headPaths.has(path)), head, rules),
    ...(base === head ? [] : sharedPaths(candidates.filter((path) => !headPaths.has(path)), base, rules)),
  ].sort((a, b) => a.path.localeCompare(b.path))
  return { units, shared }
}

export type Depth = ReturnType<typeof chooseDepth>

/** The only level uncommitted work without a stated intent runs at. */
export const UNSTATED_LEVEL: ReviewLevel = 'lite'

/**
 * The run's level and how it was chosen. Uncommitted work without a stated
 * intent runs at Lite only; a purpose with a level of its own (QA's Standard)
 * starts there; otherwise the reviewer's override, else routing. `automatic`
 * is what routing would pick (the start wizard's preview shows it), and
 * `routing` records it with the run.
 */
export function routeRun(input: {
  changes: ChangeSignals
  /** mechanicalChanges' riskPaths: a file only a rename touches isn't risk-checked. */
  riskPaths: string[]
  patterns: RegExp[]
  override: ReviewLevel | undefined
  /** Uncommitted work without `--intent`. */
  unstated: boolean
  /** The purpose's own level without a flag (`PurposeDefinition.defaultLevel`), which replaces routing's. */
  defaultLevel: ReviewLevel | undefined
  renames: RenameGroup[]
  units: string[]
  shared: SharedPath[]
}): { depth: Depth; automatic: Depth; routing: RouteRecord } {
  const { changes, riskPaths, patterns, renames, units, shared, unstated, defaultLevel, override } = input
  const depth = chooseDepth(changes, riskPaths, patterns, unstated ? UNSTATED_LEVEL : override ?? defaultLevel, renames, units, shared)
  const automatic = chooseDepth(changes, riskPaths, patterns, undefined, renames, units, shared)
  const routing: RouteRecord = { source: unstated || override || defaultLevel ? 'override' : 'automatic', automatic: automatic.level, reason: automatic.reason }
  return { depth, automatic, routing }
}

/**
 * The stages skipped from the start, before Ultra's second explainer is
 * settled: the stages the run's profile doesn't have, and those the settings
 * turn off when the profile follows them. A headless run never executes PR
 * code and stops before hand-off.
 */
export function startSkips(input: {
  /** The run's profile: the stages it has (profiles.ts). */
  plan: StagePlan
  effective: Record<'nearby' | 'execute' | 'handoff', EffectiveStage>
  headless: boolean | undefined
}): Partial<Record<Stage, string>> {
  const skip = plannedSkips(input.plan, input.effective)
  if (input.headless) {
    skip.execute = HEADLESS_NO_PR_CODE
    skip.handoff = HEADLESS_PHASE_A
  }
  return skip
}

/**
 * The Lite runs this full, deeper review follows, with their coverage moved
 * to this head (#97). Undefined when it follows none, or when a Lite head is
 * gone and its lines can't be placed.
 */
export function findEscalation(input: {
  finished: EscalationCandidate[]
  run: { level: string; incremental: boolean; head: string; override: boolean }
  isAncestor: (ancestor: string, head: string) => boolean
  /** A Lite run's coverage at this head. May throw when its head is gone. */
  moved: (lite: EscalationCandidate) => Coverage
  /** Whether a Lite run ended with fast approval ready. */
  ready: (id: string) => boolean
}): Escalation | undefined {
  const lites = liteRunsToEscalate(input.finished, input.run, input.isAncestor)
  if (!lites.length) return undefined
  try {
    const coverageByRun = lites.map((lite) => ({ covered: input.moved(lite), ready: input.ready(lite.id) }))
    const covered = unionCoverage(coverageByRun.map((item) => item.covered))
    const ready = coverageByRun.filter((item) => item.ready)
    return {
      run: lites[0].id, head: lites[0].head, covered,
      ...(ready.length ? { readyCovered: unionCoverage(ready.map((item) => item.covered)) } : {}),
    }
  } catch {
    return undefined // A Lite head is gone: the link can't place its lines.
  }
}

/** A Lite run's coverage at `head`: as it was at the same head, else moved through the diff between them. */
export const coverageAt = (lite: EscalationCandidate, head: string, diffFrom: (from: string) => string): Coverage =>
  lite.head === head ? lite.coverage! : moveCoverage(lite.coverage!, diffFrom(lite.head))
