/**
 * The review run model: which stages a run has, what each one needs before it
 * may begin, and which steps between stage states are allowed. Pure: data in,
 * data out. state.ts stores the result, and stage.ts turns it into commands.
 *
 * A stage is `pending`, `running`, `done`, `failed` or `skipped`. Done and
 * skipped both satisfy a later stage's prerequisite; failed does not.
 */
import { parseRunIdOf, runIdOf } from './target'
export const STAGES = ['plan', 'explain', 'second-explain', 'audit', 'execute', 'nearby', 'lenses', 'report', 'handoff', 'finish'] as const
export type Stage = (typeof STAGES)[number]
export type StageState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type RunState = 'active' | 'finished' | 'abandoned' | 'interrupted' | 'preparing'
export type StageAction = 'begin' | 'done' | 'fail' | 'skip'

export interface StageRow {
  stage: Stage
  state: StageState
  reason?: string | null
}

/**
 * What must be done or skipped before a stage begins. Explain needs nothing, so
 * a background explainer can start before the plan. The audit needs the plan,
 * because the plan is written before anyone reads the PR's tests. Execute
 * needs the plan too: a testing run (testing.ts) skips the audit from the start.
 */
export const PREREQUISITES: Record<Stage, readonly Stage[]> = {
  plan: [],
  explain: [],
  'second-explain': ['explain'],
  audit: ['plan'],
  execute: ['plan', 'audit'],
  nearby: ['explain', 'audit', 'execute'],
  lenses: ['explain', 'audit'],
  report: ['plan', 'explain', 'second-explain', 'audit', 'execute', 'nearby', 'lenses'],
  handoff: ['report'],
  finish: ['report', 'handoff'],
}

/** The file a stage must leave in the run's workspace before it can be done. */
export const OUTPUT: Partial<Record<Stage, string>> = {
  plan: 'plan.md',
  explain: 'explain.md',
  'second-explain': 'second-explain.md',
  audit: 'audit.md',
  execute: 'execute.md',
  nearby: 'nearby.md',
  lenses: 'lenses.md',
  report: 'report.md',
}

/** A logged tool call's arguments as text: its string values one per line when they parse as JSON, else as logged. */
function loggedText(text: string): string {
  const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
    : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
  try { return strings(JSON.parse(text)).join('\n') || text } catch { return text }
}

/**
 * Whether `text` holds explain.md's "What the diff does" section with a
 * description under it: a heading alone, or one followed only by blank lines,
 * `none` or a placeholder, is an outline, not a paraphrase (#73). `text` may be
 * a logged tool call: escaped newlines and patch `+` prefixes are read through.
 */
export function hasParaphrase(text: string): boolean {
  const lines = loggedText(text).replace(/\\r?\\n/g, '\n').split(/\r?\n/).map((line) => line.replace(/^\+/, '').trim())
  const at = lines.findIndex((line) => /^## What the diff does\s*$/.test(line))
  if (at < 0) return false
  for (const line of lines.slice(at + 1)) {
    // A heading, or a patch's next file or end, closes the section.
    if (/^#{1,6}\s/.test(line) || /^\*\*\* /.test(line)) break
    if (/[A-Za-z0-9]/.test(line) && !/^_?(?:none|tbd|todo|\.\.\.|…)\.?_?$/i.test(line) && !/^_Written after the intent was read\._$/.test(line)) return true
  }
  return false
}

/** Stages a review can't do without. Every other stage can be skipped, with a reason. */
export const REQUIRED: readonly Stage[] = ['plan', 'report', 'finish']

export const isStage = (name: string): name is Stage => (STAGES as readonly string[]).includes(name)
/** Opt-in stages are absent on older runs and when not configured. */
export const isOptInStage = (stage: Stage): boolean => stage === 'second-explain' || stage === 'lenses'
const defaultState = (stage: Stage): StageState => isOptInStage(stage) ? 'skipped' : 'pending'
const satisfied = (s: StageState | undefined) => s === 'done' || s === 'skipped'

/**
 * Why `action` on `stage` is refused, or null when it's allowed.
 * `stages` is every stage of the run; `run` is the run's own state.
 */
export function refusal(run: RunState, stages: StageRow[], action: StageAction, stage: Stage): string | null {
  if (run === 'finished') return 'this run is finished. Start a new run to review again'
  if (run === 'abandoned') return 'this run was abandoned'
  if (run === 'preparing') return 'this run is still preparing its workspace'
  if (run === 'interrupted') return 'this run was interrupted; resume it before continuing'
  const state = (s: Stage) => stages.find((row) => row.stage === s)?.state ?? defaultState(s)
  const current = state(stage)
  switch (action) {
    case 'begin': {
      if (current === 'running') return `${stage} is already running`
      if (current === 'done') return `${stage} is already done. Start a new run to redo it`
      if (current === 'skipped') return `${stage} was skipped in this run`
      const missing = PREREQUISITES[stage].filter((s) => !satisfied(state(s)))
      return missing.length ? `${stage} needs ${missing.join(', ')} done or skipped first` : null
    }
    case 'done':
    case 'fail':
      return current === 'running' ? null : `${stage} is ${current}, not running. Run \`reviewkit stage begin\` first`
    case 'skip':
      if (REQUIRED.includes(stage)) return `${stage} can't be skipped`
      // Skipping a skipped stage changes nothing, so "skip the rest" needn't know what's already skipped.
      return current === 'pending' || current === 'failed' || current === 'skipped' ? null : `${stage} is ${current}; only a pending or failed stage can be skipped`
  }
}

export const AFTER: Record<StageAction, StageState> = { begin: 'running', done: 'done', fail: 'failed', skip: 'skipped' }

/** The stages that may begin now, in review order. Empty with `done: true` once every stage is done or skipped. */
export function nextStages(run: RunState, stages: StageRow[]): { ready: Stage[]; running: Stage[]; done: boolean } {
  const state = (s: Stage) => stages.find((row) => row.stage === s)?.state ?? defaultState(s)
  const done = STAGES.every((s) => satisfied(state(s)))
  if (run !== 'active') return { ready: [], running: [], done }
  return {
    ready: STAGES.filter((s) => refusal(run, stages, 'begin', s) === null),
    running: STAGES.filter((s) => state(s) === 'running'),
    done,
  }
}

/**
 * A PR run's id is `<pr>-<seq>`, and another target's is `<key>-<seq>` (target.ts):
 * the target stays readable in logs, which `reviewkit usage` matches on.
 */
export const runId = runIdOf
export const parseRunId = parseRunIdOf
/** Where a run's files live, relative to the repository root. Derived from the id, so any session can find it. */
export const workspaceOf = (target: string, seq: number) => `.review/${target}/runs/${seq}`

/** The stages a Lite review never runs: its one pass is the report stage. */
export const LITE_SKIPS: readonly Stage[] = ['plan', 'explain', 'audit', 'execute', 'nearby', 'handoff']

/** Why a Standard run skips nearby: the search for older bugs is Deep's and Ultra's. */
export const STANDARD_NEARBY = 'Standard: runs at Deep and Ultra'

/**
 * The stages a new run skips from the start, with the reason the report's
 * `Skipped:` line gives. `settings` is `effectiveStages` from settings.ts: the
 * reviewer's choices limited by what the project supports. Lite skips every
 * analysis stage and the hand-off; its single pass runs as the report stage.
 * Standard skips nearby. Its execute runs on demand: `work` skips it when the
 * audit leaves no untested high-risk case (`executeOnDemand` in stage-spec.ts).
 */
export function plannedSkips(
  level: string,
  settings: Record<'nearby' | 'execute' | 'handoff', { run: boolean; reason?: string }>,
): Partial<Record<Stage, string>> {
  const skips: Partial<Record<Stage, string>> = {}
  if (level === 'lite') {
    for (const stage of LITE_SKIPS) skips[stage] = 'Lite'
    return skips
  }
  for (const stage of ['nearby', 'execute', 'handoff'] as const) {
    const s = settings[stage]
    if (!s.run) skips[stage] = s.reason ?? 'turned off'
    // Quick runs started before Lite existed keep their old skips.
    else if (level === 'quick' && stage !== 'handoff') skips[stage] = 'Quick'
    else if (level === 'standard' && stage === 'nearby') skips[stage] = STANDARD_NEARBY
  }
  return skips
}

/**
 * The stages this headless session runs, in order, when the launcher started
 * a session per stage or per group of stages (`REVIEWKIT_HEADLESS_STAGE`, a
 * comma-separated list, with `REVIEWKIT_HEADLESS_RUN` naming this run). At
 * Standard, explain and plan share one. Undefined otherwise.
 */
export function pinnedStages(run: { id: string; mode: string }): Stage[] | undefined {
  const list = process.env.REVIEWKIT_HEADLESS_STAGE
  if (run.mode !== 'headless' || process.env.REVIEWKIT_HEADLESS_RUN !== run.id || !list) return undefined
  const stages = list.split(',').map((s) => s.trim())
  return stages.every(isStage) ? stages : undefined
}
