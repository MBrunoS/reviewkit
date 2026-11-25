/**
 * Run profiles (#122): what a run's purpose and level decide, as data. Each purpose × level
 * has one profile, built from the shared parts below, and consumers read the profile
 * instead of checking the purpose or comparing the level to a literal.
 *
 * Step 1 covers the stage specs: skills, inputs, limits and instructions. Later steps add
 * the report profile, the stages a run has (replacing TESTING_SKIPS) and history filtering.
 */
import { isStoredLevel, STANDARD_OUTPUT, STANDARD_PLAN_CASES, STORED_LEVELS, type StoredLevel } from './depth'
import { MECHANICAL_FILE } from './mechanical'
import { STAGES, type Stage } from './runs'
import type { InvestigationLimits } from './settings'
import { COMMENTS_FILE, NON_FINDINGS_FILE } from './settled'
import { isTestingRun, TESTING_PURPOSE } from './testing'

export const PURPOSES = ['review', TESTING_PURPOSE] as const
export type Purpose = (typeof PURPOSES)[number]
type LimitKey = keyof InvestigationLimits
type PerStage<T> = Record<Stage, T>

export interface RunProfile {
  purpose: Purpose
  level: StoredLevel
  /** What the run records as `RunConfig.purpose` and a stage spec's `purpose`: a code review records none. */
  recordedPurpose?: typeof TESTING_PURPOSE
  /** The skill each stage follows, by name under skills/. */
  skills: PerStage<string>
  /** The workspace files each stage may read, in order. */
  inputs: PerStage<readonly string[]>
  /** The investigation limits each stage follows. */
  limits: PerStage<readonly LimitKey[]>
  /** What this purpose and level tell each stage, after the limits and before the evidence ledger. */
  instructions: Partial<PerStage<readonly string[]>>
  /** What this purpose and level tell each stage last, before the rule against approving. */
  closingInstructions: Partial<PerStage<readonly string[]>>
  /** Stage output caps (budget.output), and the stages that get them. */
  outputBudget?: { budget: typeof STANDARD_OUTPUT; stages: readonly Stage[] }
  /** The stage a single-pass level (Lite) runs its whole review in. */
  singlePass?: Stage
  /** How much explain covers: every hunk, or only what removed behaviour, claims and signals flag (#61). */
  explainScope: 'targeted' | 'full'
  /** Whether the report sends findings to a verifier. */
  verifiesFindings: boolean
  /** Whether the report reads what's already settled (a PR's threads, the project's non-findings) before recording findings. */
  readsSettled: boolean
  /** Whether execute runs only when the audit leaves an untested high-risk case. */
  executeOnDemand: boolean
}

// Shared parts.

const SKILLS: PerStage<string> = {
  plan: 'review-plan', explain: 'review-explain', 'second-explain': 'review-second-explain', audit: 'review-audit', execute: 'review-execute',
  nearby: 'review-nearby', lenses: 'review-lenses', report: 'review-report', handoff: 'review-handoff', finish: 'review-finish',
}
const INPUTS: PerStage<readonly string[]> = {
  plan: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', 'callers.md', 'project.md', 'org-misses.md'],
  explain: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'project.md', 'org-misses.md'],
  'second-explain': ['source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'intent.md', 'files.md', 'project.md'],
  audit: ['meta.json', 'intent.md', 'plan.md', 'tests.diff', 'source.diff', 'signals.md', MECHANICAL_FILE, 'project.md'],
  execute: ['meta.json', 'plan.md', 'audit.md', 'project.md'],
  nearby: ['meta.json', 'plan.md', 'explain.md', 'execute.md'],
  lenses: ['meta.json', 'intent.md', 'files.md', 'source.diff', 'signals.md', MECHANICAL_FILE, 'callers.md', 'project.md'],
  report: ['meta.json', 'intent.md', 'plan.md', 'explain.md', 'audit.md', 'execute.md', 'nearby.md', 'signals.md', MECHANICAL_FILE, COMMENTS_FILE, NON_FINDINGS_FILE],
  handoff: ['meta.json', 'intent.md', 'review.json', 'report.md', 'report-prose.json', 'checklist.md', 'plan.md', 'explain.md', 'audit.md', 'execute.md', 'project.md', 'app-preparation.json', 'preparation-choice.json'],
  // report.md stays an input for drafts made before v0.7, which have no complete review.json.
  finish: ['meta.json', 'review.json', 'report.md', 'report-prose.json', 'checklist.md'],
}
const STAGE_LIMITS: Partial<PerStage<readonly LimitKey[]>> = {
  plan: ['additionalFiles'], explain: ['additionalFiles'], 'second-explain': ['additionalFiles'], nearby: ['leads'], lenses: ['additionalFiles'], execute: ['probes'], handoff: ['checks'],
}

/** A testing run (testing.ts) has no explanation or audit: execute works from the plan, and the report from the plan and probes. */
const TESTING_INPUTS: Partial<PerStage<readonly string[]>> = {
  execute: ['meta.json', 'plan.md', 'project.md'],
  report: ['meta.json', 'intent.md', 'plan.md', 'execute.md'],
  handoff: ['meta.json', 'intent.md', 'review.json', 'report.md', 'report-prose.json', 'checklist.md', 'plan.md', 'execute.md', 'project.md', 'app-preparation.json', 'preparation-choice.json'],
}
const TESTING_INSTRUCTION = 'purpose is "testing": this run tests the change and reviews no code. Explain, audit and nearby did not run, and nothing here records a code finding. Where the skill has a testing branch, take it; otherwise follow the skill as written.'

/**
 * A Lite run's single pass runs as its report stage, with its own skill and the scripted context only.
 * It writes the report, so it reads what's already settled too, last (#74, #71).
 */
const LITE_PASS: Stage = 'report'
const LITE_SKILL = 'review-lite'
const LITE_INPUTS = ['meta.json', 'intent.md', 'files.md', 'source.diff', 'tests.diff', 'signals.md', MECHANICAL_FILE, 'project.md', 'org-misses.md', COMMENTS_FILE, NON_FINDINGS_FILE]
const LITE_INSTRUCTION = 'This is a Lite review: one pass in this session. Do not dispatch subagents, run a verifier, start the revert check or execute PR code. Write findings, report-prose.json and the rendered report as the skill says.'

/**
 * At Standard, the limits a stage gets besides its own: reading beyond the
 * diff and context files for every stage that reads code, and follow-up leads
 * for those that trace effects (#86). Deep keeps the per-stage list alone.
 */
const STANDARD_LIMITS: Partial<PerStage<readonly LimitKey[]>> = {
  plan: ['additionalFiles', 'leads'], explain: ['additionalFiles', 'leads'], audit: ['additionalFiles', 'leads'], report: ['additionalFiles'],
}
const OUTPUT_STAGES: readonly Stage[] = ['plan', 'explain', 'audit', 'execute', 'report']

/** The stages whose output can carry a `## Needs Deep` section, which the report's "Deep suggested" line reads. */
export const NEEDS_DEEP_FILES: Partial<PerStage<string>> = { plan: 'plan.md', explain: 'explain.md', audit: 'audit.md' }

/** Searches and listings a Standard stage may run to locate code before each further one counts as a lead (#86). */
export const STANDARD_FREE_SEARCHES = 2

/**
 * Standard's rule for searches: a measured run's explain ran 6 `git grep`s and
 * plan and audit more greps and `ls-tree`s, none counted against `leads`.
 */
export function standardSearchRule(file: string): string {
  return `Searches count at Standard: a search or listing past the diff and the context files (git grep, git ls-tree, Grep, Glob) is a lead, and counts toward budget.limits.leads. The first ${STANDARD_FREE_SEARCHES} in this stage are free, to locate code the diff names; check callers.md for callers before searching. Past the limit, record what you would search for as kind "unchecked", reason "limit", or write it under "## Needs Deep" in ${file}.`
}

/** What Standard looks for, said in each Standard spec that reads code (#86). Open-ended reasoning past it is Deep's. */
function standardScope(stage: Stage): string | null {
  const file = NEEDS_DEEP_FILES[stage]
  if (file) return `Standard scope: look only at the intent's claims, removed behaviour, what signals.md flags, and untested high-risk cases. Open-ended reasoning past those (other callers, renames elsewhere, malformed inputs nobody claimed, configuration paths the diff doesn't touch) is Deep's. When you notice such a risk, or a lead past your limits, write one line naming it under "## Needs Deep" in ${file} and do not investigate it. The report copies that line as written: describe the risk, without plan case IDs or workspace file names. With nothing to add, leave the section out.`
  if (stage === 'report') return 'Standard scope: consolidate what the stages found; do not investigate new risks. The renderer reads "## Needs Deep" from plan.md, explain.md and audit.md for its "Deep suggested" line.'
  return null
}

/** Standard's instructions for a stage. A testing run records no findings, so it gets no report scope or output caps. */
function standardInstructions(stage: Stage, testing: boolean): string[] {
  const scope = standardScope(stage)
  const deepFile = NEEDS_DEEP_FILES[stage]
  return [
    ...(scope && !(testing && stage === 'report') ? [scope] : []),
    ...(stage === 'plan' ? [`At Standard, plan at most ${STANDARD_PLAN_CASES} cases, ranked by risk, the High ones first. This replaces the skill's case count. A risk that doesn't fit gets one line under "## Needs Deep" instead of a case.`] : []),
    ...(deepFile ? [standardSearchRule(deepFile)] : []),
    ...(OUTPUT_STAGES.includes(stage) && !testing ? [`Output budget (budget.output): keep each finding's evidence to at most ${STANDARD_OUTPUT.evidenceSentences} sentences and its fix to ${STANDARD_OUTPUT.fixSentences}, with one path:line each.${stage === 'report' ? ` Aim for at most ${STANDARD_OUTPUT.reportLines} lines in report.md; check report warns past it. Caps and Also noted keep the findings; never drop one to fit.` : ''}`] : []),
  ]
}

/** Per stage, the non-empty lists only. */
function perStage<T>(of: (stage: Stage) => readonly T[]): Partial<PerStage<readonly T[]>> {
  return Object.fromEntries(STAGES.flatMap((stage) => {
    const list = of(stage)
    return list.length ? [[stage, list]] : []
  }))
}

/**
 * One purpose at one level. A testing run starts only at Standard or Deep (`testingOptionProblem`),
 * but every pair has a profile, so a stored run at any level still gets the specs it got before.
 */
function build(purpose: Purpose, level: StoredLevel): RunProfile {
  const testing = purpose === TESTING_PURPOSE
  const standard = level === 'standard'
  const singlePass = level === 'lite' ? LITE_PASS : undefined
  const fullStages = <T>(of: (stage: Stage) => T): PerStage<T> => Object.fromEntries(STAGES.map((stage) => [stage, of(stage)])) as PerStage<T>
  return {
    purpose,
    level,
    ...(testing ? { recordedPurpose: TESTING_PURPOSE } : {}),
    skills: fullStages((stage) => (stage === singlePass ? LITE_SKILL : SKILLS[stage])),
    inputs: fullStages((stage) => (stage === singlePass ? LITE_INPUTS : (testing && TESTING_INPUTS[stage]) || INPUTS[stage])),
    limits: fullStages((stage) => (stage === singlePass ? ['additionalFiles']
      : [...new Set([...STAGE_LIMITS[stage] ?? [], ...(standard ? STANDARD_LIMITS[stage] ?? [] : [])])])),
    instructions: perStage((stage) => [...(testing ? [TESTING_INSTRUCTION] : []), ...(standard ? standardInstructions(stage, testing) : [])]),
    closingInstructions: perStage((stage) => (stage === singlePass ? [LITE_INSTRUCTION] : [])),
    ...(standard ? { outputBudget: { budget: STANDARD_OUTPUT, stages: OUTPUT_STAGES } } : {}),
    ...(singlePass ? { singlePass } : {}),
    explainScope: standard ? 'targeted' : 'full',
    verifiesFindings: !testing && !singlePass,
    readsSettled: !testing,
    executeOnDemand: standard && !testing,
  }
}

const PROFILES: ReadonlyMap<string, RunProfile> = new Map(PURPOSES.flatMap((purpose) => STORED_LEVELS.map((level) => [`${purpose} ${level}`, build(purpose, level)] as const)))

/** The profile for a purpose and level. Throws on a level no run can have. */
export function resolveProfile(purpose: Purpose, level: string): RunProfile {
  if (!isStoredLevel(level)) throw new Error(`invalid review level: ${level}`)
  return PROFILES.get(`${purpose} ${level}`)!
}

/** A run's profile, from its recorded purpose and level. */
export const profileOf = (run: { level: string; config?: { purpose?: string } | null }): RunProfile =>
  resolveProfile(isTestingRun(run) ? TESTING_PURPOSE : 'review', run.level)
